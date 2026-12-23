import { AuthError } from "@azure/msal-node"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { mkdtempSync, rmSync } from "node:fs"
import { DEFAULT_SELECTION, disabledFolders, type ServiceSelection } from "../src/shared/services/modules"
import { createHash, randomBytes } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { BackupEngine, type BackupJob, CONSECUTIVE_AUTH_FAILURE_LIMIT, NetworkCircuit, safeFileName, verifyStorageAccess } from "../src/main/backup/engine"
import { scheduledResult } from "../src/main/backup/scheduler"
import { FailedAttemptLog } from "../src/main/backup/failed-attempts"
import { firstBackupEvent } from "../src/main/setup-diagnostics/hooks"
import { backupRoutes, jobStatus, surfaceTokenErrors } from "../src/main/api/desktop-routes"
import { NextRequest } from "../src/main/api/next-server-shim"
import { handleLocalBlobRequest, localAccountFromUrl } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { localStorageAccountName } from "../src/shared/constants"
import { manifestCoverage } from "../src/shared/backup-outcomes"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { memoryStore, withServerDate, EMPTY_TENANT_SINGLETONS } from "./helpers"

const TENANT = "11111111-1111-1111-1111-111111111111"
const CLIENT = "22222222-2222-2222-2222-222222222222"

function fakeGraph(overrides: Record<string, Response | (() => Response)> = {}) {
  const pages: Record<string, unknown> = {
    "/beta/deviceManagement/deviceConfigurations": {
      value: [{ id: "dc1", displayName: "Win: BitLocker/Encryption" }],
      "@odata.nextLink": "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations?page=2",
    },
    "/beta/deviceManagement/deviceConfigurations?page=2": { value: [{ id: "dc2", displayName: "Win: BitLocker/Encryption" }] },
    "/beta/deviceManagement/deviceCompliancePolicies": { value: [{ id: "cp1", displayName: "Compliance" }] },
    "/beta/deviceManagement/configurationPolicies": { value: [{ id: "sc1", name: "Settings catalog" }] },
    // The tenant-wide settings singleton, as a lab tenant returned it: compliance settings next to unrelated features.
    "/beta/deviceManagement/settings": {
      "@odata.context": "https://graph.microsoft.com/beta/$metadata#deviceManagement/settings",
      deviceComplianceCheckinThresholdDays: 0,
      isScheduledActionEnabled: true,
      secureByDefault: false,
      enhancedJailBreak: false,
      deviceInactivityBeforeRetirementInDay: 0,
      derivedCredentialProvider: "notConfigured",
      androidDeviceAdministratorEnrollmentEnabled: false,
      enableLogCollection: true,
    },
  }
  return (url: URL) => {
    const key = url.pathname.replace(/^\//, "/") + url.search
    const override = overrides[key]
    if (override) return typeof override === "function" ? override() : override
    if (key in pages) return Response.json(pages[key])
    if (url.pathname in EMPTY_TENANT_SINGLETONS) return EMPTY_TENANT_SINGLETONS[url.pathname]!()
    if (INTUNE_TYPES.some((type) => url.pathname === `/beta/${type.path}`)) return Response.json({ value: [] })
    if (url.pathname.endsWith("/assignments")) return Response.json({ value: [] })
    const id = url.pathname.split("/").pop()
    const expansion = url.searchParams.get("$expand")
    const collections = expansion === "settings" ? { settings: [] } : expansion?.startsWith("scheduledActionsForRule")
      ? { assignments: [], scheduledActionsForRule: [] } : expansion === "assignments" ? { assignments: [] } : {}
    return Response.json({ "@odata.context": "ctx", ...collections, id, detail: true })
  }
}

function setup(graph = fakeGraph(), concurrency?: number, unattendedTokens?: ConstructorParameters<typeof BackupEngine>[0]["unattendedTokens"], options?: Pick<ConstructorParameters<typeof BackupEngine>[0], "archiveIntuneAudit" | "now" | "services">) {
  const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-engine-")), [randomBytes(32)])
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, request)
    if (url.hostname === "graph.microsoft.com") return graph(url)
    throw new Error(`unexpected ${url}`)
  }) as unknown as typeof fetch
  const getToken = vi.fn(async () => "token")
  const engine = new BackupEngine({ fetch: fetchImpl, getToken, unattendedTokens, ...options, ...(concurrency === undefined ? {} : { concurrency }) })
  return { engine, store, getToken, account: localStorageAccountName(TENANT) }
}

/** The job once its run has settled, including anything it records after it stopped. */
async function finished(engine: BackupEngine, id: string) {
  return engine.waitForJob(engine.get(id)!)
}

describe("BackupEngine", () => {
  it.each([["TenuVault app", TENUVAULT_CLIENT_ID], ["own registration", CLIENT]])(
    "keeps a silent sign-in failure out of backup logs and history with %s",
    async (_method, clientId) => {
      const username = "private-admin@example.test"
      const history = new FailedAttemptLog(memoryStore())
      const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-engine-")), [randomBytes(32)])
      const account = localStorageAccountName(TENANT)
      const engine = new BackupEngine({
        fetch: (input, init) => handleLocalBlobRequest(store, new Request(input, init)),
        // An OAuth error can reach the token consumer without a SignInRequiredError wrapper.
        getToken: async () => { throw new AuthError("interaction_required", "", `Sign in again as ${username} (AADSTS50076).`) },
        onFinished: (job, request) => history.finished(job, request),
      })
      const job = await finished(engine, engine.start({ tenantId: TENANT, clientId, storageAccountName: account }).id)
      const attempts = history.list(TENANT)
      expect(job.status).toBe("Failed")
      expect(JSON.stringify({ job, attempts })).not.toContain(username)
      expect(job.log.join("\n")).toContain("AADSTS50076")
      expect(attempts).toMatchObject([{ runId: job.id, message: expect.stringContaining("Sign in again") }])
    },
  )

  it.each([
    [400, "InvalidHeaderValue", "Check that the backup storage is available and retry."],
    [403, "AuthenticationFailed", "Sign in again to this tenant."],
    [404, "BlobNotFound", "Check the configured container or backup location."],
    [403, "AuthorizationFailure", "Allow this computer's public IP address in the storage account's networking settings, or connect through a network it allows."],
  ])("reports Azure Blob HTTP %i %s in the job and history with relevant guidance", async (status, code, guidance) => {
    const identifier = "private-admin@example.test"
    const history = new FailedAttemptLog(memoryStore())
    const engine = new BackupEngine({
      fetch: async () => new Response(`<Error><Code>${code}</Code><Message>Could not use ${identifier}.</Message></Error>`, { status }),
      getToken: async () => "token",
      onFinished: (job, request) => history.finished(job, request),
    })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "example" }).id)
    const attempts = history.list(TENANT)
    expect(job.status).toBe("Failed")
    expect(JSON.stringify({ job, attempts })).not.toContain(identifier)
    const detail = `HTTP ${status}, ${code}`
    expect(job.log.join("\n")).toContain(detail)
    expect(job.log.join("\n")).toContain(guidance)
    expect(attempts).toMatchObject([{ runId: job.id, message: expect.stringContaining(detail) }])
    expect(attempts[0]?.message).toContain(code === "AuthorizationFailure" ? "Allow this computer's public IP address" : guidance)
    expect(firstBackupEvent(job)).toEqual({ name: "first_backup", props: { result: "failed", errorClass: status === 403 ? "permission" : "storage" } })
  })

  it.each([
    [404, "Microsoft Graph request failed (HTTP 404)."],
    [429, "Microsoft Graph throttled the request (HTTP 429)."],
  ])("keeps Graph HTTP %i guidance for an unreadable type", async (status, guidance) => {
    const graph = fakeGraph({
      "/beta/deviceManagement/deviceCompliancePolicies": () => new Response("", { status, headers: { "retry-after": "0.001" } }),
    })
    const { engine, store, account } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(job.log.join("\n")).toContain(guidance)
    expect(metadata.Outcomes).toContainEqual(expect.objectContaining({ Folder: "CompliancePolicies", Outcome: "failed", Error: guidance, Status: status }))
  })

  it.each(["", null, false])("marks the type unread when a later list page has a continuation of %j", async (nextLink) => {
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations?page=2": Response.json({ value: [], "@odata.nextLink": nextLink }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata).toMatchObject({ Status: "CompletedWithWarnings", Coverage: "Incomplete" })
    expect(metadata.Outcomes).toContainEqual({
      Folder: "DeviceConfigurations", Outcome: "failed", Saved: 0, Error: "Graph returned an invalid continuation link",
    })
  })

  it.each([429, 503])("marks a later page unread after HTTP %i retries run out", async (status) => {
    const retry = vi.fn(() => new Response("", { status, headers: { "retry-after": "0.001" } }))
    const { engine, store, account } = setup(fakeGraph({ "/beta/deviceManagement/deviceConfigurations?page=2": retry }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(retry).toHaveBeenCalledTimes(status === 429 ? 6 : 3)
    expect(metadata).toMatchObject({ Coverage: "Incomplete", FailedTypes: ["DeviceConfigurations"] })
    expect(metadata.Outcomes).toContainEqual(expect.objectContaining({ Folder: "DeviceConfigurations", Outcome: "failed", Saved: 0, Status: status }))
  })

  it("leaves the type unread when a later page is cancelled", async () => {
    let job!: ReturnType<BackupEngine["start"]>
    const { engine, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations?page=2": () => {
        engine.cancel(job.id)
        return Response.json({ value: [] })
      },
    }))
    job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account })
    await engine.waitForJob(job)
    expect(job.status).toBe("Cancelled")
    expect(job.outcomes).toMatchObject({ coverage: "incomplete" })
    expect(job.outcomes?.types).toContainEqual(expect.objectContaining({ folder: "DeviceConfigurations", outcome: "failed", saved: 0 }))
  })

  it("keeps policy names recognizable while masking account identifiers in item failures", async () => {
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations": Response.json({ value: [{ id: "dc1", displayName: "BitLocker (admin+lab@example.test, guest_example.test#EXT#@tenant.onmicrosoft.com)" }] }),
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": Response.json({ error: { code: "BadRequest" } }, { status: 400 }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const masked = "BitLocker ([redacted], [redacted])"
    expect(job.log.join("\n")).toContain(`Could not back up "${masked}"`)
    const errors = job.results?.types.find(type => type.folder === "DeviceConfigurations")?.errors
    expect(errors).toEqual([expect.stringContaining(`Item "${masked}":`)])
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    const { notReadReasons } = manifestCoverage(metadata)
    expect(notReadReasons?.DeviceConfigurations).toContain(`Item "${masked}":`)
    expect(JSON.stringify({ log: job.log, errors, notReadReasons })).not.toMatch(/admin\+lab@|guest_example\.test#EXT#@/i)
  })

  it("keeps a personal policy name out of failed assignment recovery diagnostics", async () => {
    const name = "Private Ada Lovelace"
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations": Response.json({ value: [{ id: "dc1", displayName: name }] }),
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": Response.json({ id: "dc1", displayName: name }),
      "/beta/deviceManagement/deviceConfigurations/dc1/assignments": Response.json({}, { status: 400 }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    const errors = job.results?.types.find(type => type.folder === "DeviceConfigurations")?.errors
    const reason = manifestCoverage(metadata).notReadReasons?.DeviceConfigurations
    expect.soft(job.log.join("\n")).toContain("Could not back up device configuration profiles:")
    expect.soft(reason).toContain("device configuration profiles:")
    expect(JSON.stringify({ log: job.log, errors, reason, outcomes: metadata.Outcomes })).not.toContain(name)
  })

  it("keeps a personal policy name out of invalid detail diagnostics", async () => {
    const name = "Ada Lovelace"
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations": Response.json({ value: [{ id: "dc1", displayName: name }] }),
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": Response.json({ id: "wrong-id", displayName: name, assignments: [] }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    const errors = job.results?.types.find(type => type.folder === "DeviceConfigurations")?.errors
    const reason = "device configuration profiles: Microsoft Graph returned a policy without the requested id"
    expect.soft(job.log.join("\n")).toContain(`Could not back up ${reason}`)
    expect.soft(errors).toEqual([reason])
    expect.soft(manifestCoverage(metadata).notReadReasons?.DeviceConfigurations).toContain(reason)
    expect(JSON.stringify({ log: job.log, errors, metadata })).not.toContain(name)
  })

  it("keeps encoded account identifiers from rejected detail continuations out of backup diagnostics", async () => {
    const accountPath = encodeURIComponent("private-admin+backup@example.test")
    const graph = fakeGraph({
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": Response.json({
        id: "dc1", assignments: [],
        "assignments@odata.nextLink": `https://graph.microsoft.com/beta/users/${accountPath}?page=2`,
      }),
    })
    const { engine, store, account } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    const errors = job.results?.types.find(type => type.folder === "DeviceConfigurations")?.errors
    expect(job.log.join("\n")).toContain("Invalid Graph continuation link (it moves to another collection)")
    expect(JSON.stringify({ log: job.log, errors, outcomes: metadata.Outcomes })).not.toContain(accountPath)
  })

  it.each([
    ["invalid expanded collection", { assignments: null }, "Graph returned an invalid policy collection"],
    ["missing assignment ID", { assignments: [{}] }, "Microsoft Graph returned a collection entry without id"],
    ["invalid continuation link", { assignments: [], "assignments@odata.nextLink": null }, "Graph returned an invalid continuation link"],
    ["continuation to another collection", { assignments: [], "assignments@odata.nextLink": "https://graph.microsoft.com/beta/users?page=2" }, "Invalid Graph continuation link (it moves to another collection)"],
    ["invalid continuation body", { assignments: [], "assignments@odata.nextLink": "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations/dc1/assignments?page=2" }, "Graph returned an invalid policy collection"],
    ["invalid JSON", {}, "Microsoft Graph returned invalid JSON."],
    ["continuation HTTP error", { assignments: [], "assignments@odata.nextLink": "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations/dc1/assignments?page=2" }, "Microsoft Graph request failed (HTTP 400)."],
  ])("keeps a personal policy name out of policy read diagnostics for %s", async (failure, page, message) => {
    const name = "Private Ada Lovelace"
    const configs = "/beta/deviceManagement/deviceConfigurations"
    const { engine, store, account } = setup(fakeGraph({
      [configs]: Response.json({ value: [{ id: "dc1", displayName: name }] }),
      [`${configs}/dc1?$expand=assignments`]: () => failure === "invalid JSON" ? new Response("") : Response.json({ id: "dc1", displayName: name, ...page }),
      [`${configs}/dc1/assignments?page=2`]: () => failure === "continuation HTTP error" ? new Response(null, { status: 400 }) : Response.json({ value: null }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    const errors = job.results?.types.find(type => type.folder === "DeviceConfigurations")?.errors
    const reason = `device configuration profiles: ${message}`
    expect.soft(job.log.join("\n")).toContain(`Could not back up ${reason}`)
    expect.soft(errors).toEqual([reason])
    expect.soft(manifestCoverage(metadata).notReadReasons?.DeviceConfigurations).toContain(reason)
    expect(JSON.stringify({ log: job.log, errors, metadata })).not.toContain(name)
  })

  it("records the Intune audit window and keeps a denied archive read as a warning", async () => {
    let now = new Date("2026-11-23T12:00:00Z")
    let denied: number | false = false
    let enabled = false
    let services: ServiceSelection["services"] = ["intune"]
    const auditCalls = vi.fn()
    const event = { id: "audit-1", activityDateTime: "2026-11-23T11:58:00Z", actor: { userPrincipalName: "megan@contoso.example" } }
    const otherGraph = fakeGraph()
    const { engine, store, account } = setup((url) => {
      if (!url.pathname.endsWith("/auditEvents")) return otherGraph(url)
      auditCalls()
      return denied ? Response.json({ error: { code: "InvalidAuthenticationToken", message: "private Graph message" } }, { status: denied }) : Response.json({ value: [event] })
    }, undefined, undefined, { archiveIntuneAudit: () => enabled, now: () => now, services: () => ({ services }) })
    const request = { tenantId: TENANT, clientId: CLIENT, storageAccountName: account }
    const body = async (folder: string, name: string) => JSON.parse((await store.get(account, "intune-backups", `${folder}/${name}`)).data.toString())
    const off = await finished(engine, engine.start(request).id)
    enabled = true
    services = ["conditionalAccess"]
    now = new Date("2026-11-23T11:59:59Z")
    // Nothing of Intune is read for a tenant that turned it off.
    expect((await finished(engine, engine.start(request).id)).results?.warnings).toBe(0)
    services = ["intune"]
    enabled = false
    expect(auditCalls).not.toHaveBeenCalled()
    expect(await body(off.backupFolder!, "metadata.json")).not.toHaveProperty("AuditArchiveWarning")
    now = new Date("2026-11-23T12:00:01Z")
    enabled = true
    const saved = await finished(engine, engine.start(request).id)
    const window = { from: "2025-11-23T12:00:01.000Z", to: now.toISOString(), count: 1 }
    expect(await body(saved.backupFolder!, "metadata.json")).toMatchObject({ Status: "Success", AuditArchive: window })
    expect(await body(saved.backupFolder!, "AuditEvents/auditEvents.json")).toEqual({ window, value: [event] })
    const file = (await store.get(account, "intune-backups", `${saved.backupFolder}/AuditEvents/auditEvents.json`)).data
    expect((await body(saved.backupFolder!, "metadata.json")).AuditArchive.sha256).toBe(createHash("sha256").update(file).digest("hex"))
    now = new Date("2026-11-23T12:01:00Z")
    denied = 403
    const warned = await finished(engine, engine.start(request).id)
    expect(warned).toMatchObject({ status: "Completed", failures: 0, results: { warnings: 1 } })
    const metadata = await body(warned.backupFolder!, "metadata.json")
    expect(metadata).toMatchObject({ Status: "Success", AuditArchiveWarning: true, Warnings: [expect.stringContaining("audit log not archived")] })
    expect(metadata).not.toHaveProperty("AuditArchive")
    expect(metadata.Warnings[0]).toContain("DeviceManagementApps.Read.All")
    expect(metadata.Warnings[0]).not.toContain("private Graph message")
    // An expired sign-in this late costs the archive, never the policies that are already saved.
    now = new Date("2026-11-23T12:01:30Z")
    denied = 401
    const expired = await finished(engine, engine.start(request).id)
    expect(expired).toMatchObject({ status: "Completed", failures: 0, results: { warnings: 1 } })
    expect(await body(expired.backupFolder!, "metadata.json")).toMatchObject({ Status: "Success", AuditArchiveWarning: true })
    denied = false
    now = new Date("2026-11-23T12:02:00Z")
    const recovered = await finished(engine, engine.start(request).id)
    expect(await body(recovered.backupFolder!, "metadata.json")).toMatchObject({
      Status: "Success",
      AuditArchive: { from: "2026-11-23T11:30:01.000Z", to: now.toISOString(), count: 0 },
    })
  })

  it("ends the Intune audit archive at Microsoft's time when the clock of this computer is ahead", async () => {
    const real = Date.parse("2026-11-23T12:00:00Z")
    const graph = fakeGraph()
    const { engine, store, account } = setup((url) => {
      const response = url.pathname.endsWith("/auditEvents") ? Response.json({ value: [] }) : graph(url)
      response.headers.set("date", new Date(real).toUTCString())
      return response
    }, undefined, undefined, { archiveIntuneAudit: () => true, now: () => new Date(real + 3 * 60 * 60_000), services: () => ({ services: ["intune"] }) })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    const to = Date.parse(metadata.AuditArchive.to)
    expect(to).toBeLessThanOrEqual(real)
    expect(to).toBeGreaterThan(real - 60_000)
    expect(metadata).not.toHaveProperty("AuditArchivePartial")
    expect(metadata.AuditArchiveClockAhead).toBe(true)
    expect(job.log.join("\n")).toContain("clock is ahead of Microsoft's time")
  })

  it("keeps every policy when names and id prefixes repeat", async () => {
    // Intune's default enrollment configurations share a display name and the tenant GUID id prefix.
    const prefix = "7192bb9f-ffa6-4f50-9176-7603cd9450d6"
    const defaults = ["DefaultLimit", "DefaultPlatformRestrictions", "DefaultWindowsHelloForBusiness", "WindowsRestore"]
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceEnrollmentConfigurations": Response.json({
        value: defaults.map((name) => ({ id: `${prefix}_${name}`, displayName: "All users and all devices" })),
      }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)

    const enrollment = (await store.list(account, "intune-backups")).filter((b) => b.name.includes("/EnrollmentConfigurations/"))
    expect(enrollment).toHaveLength(defaults.length)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata.ItemCounts.EnrollmentConfigurations).toBe(defaults.length)
  })

  it("saves Autopilot devices from their list entries, named by serial number and counted apart from policies", async () => {
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/windowsAutopilotDeviceIdentities": Response.json({
        value: [
          { id: "ap-1", serialNumber: "SN-0001", model: "Laptop 7", groupTag: "Sales", displayName: "", productKey: "PK", deviceAccountPassword: "secret", lastContactedDateTime: "2026-11-01T10:00:00Z" },
          { id: "ap-2", serialNumber: "SN-0002", model: "Laptop 7", groupTag: "", displayName: null },
        ],
      }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Completed")
    const devices = (await store.list(account, "intune-backups")).filter((b) => b.name.includes("/AutopilotDevices/")).map((b) => b.name.split("/").pop())
    expect(devices.sort()).toEqual(["SN-0001.json", "SN-0002.json"])
    const saved = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/AutopilotDevices/SN-0001.json`)).data.toString())
    expect(saved).toMatchObject({ id: "ap-1", serialNumber: "SN-0001", groupTag: "Sales", displayName: "", userPrincipalName: "" })
    for (const left of ["productKey", "deviceAccountPassword", "lastContactedDateTime"]) expect(saved).not.toHaveProperty(left)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata.ItemCounts).toMatchObject({ AutopilotDevices: 2, TotalPolicies: 7 })
    expect(job.totalPolicies).toBe(7)
  })

  it("reads no Autopilot device by ID", async () => {
    const graph = fakeGraph({
      "/beta/deviceManagement/windowsAutopilotDeviceIdentities": Response.json({ value: [{ id: "ap-1", serialNumber: "SN-0001" }] }),
    })
    const paths: string[] = []
    const { engine, account } = setup((url) => {
      paths.push(url.pathname)
      return graph(url)
    })
    await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(paths.filter((path) => path.startsWith("/beta/deviceManagement/windowsAutopilotDeviceIdentities/"))).toEqual([])
  })

  it("fails a backup when none of its policy reads succeeded", async () => {
    const denied = () => Response.json({ error: { message: "Forbidden" } }, { status: 403 })
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": denied,
      "/beta/deviceManagement/deviceConfigurations/dc2?$expand=assignments": denied,
      "/beta/deviceManagement/deviceCompliancePolicies/cp1?$expand=scheduledActionsForRule($expand=scheduledActionConfigurations),assignments": denied,
      "/beta/deviceManagement/configurationPolicies/sc1?$expand=settings": denied,
      // A denied tenant-wide setting is skipped like a denied list, not counted as a failure.
      "/beta/deviceManagement/settings": denied,
      "/beta/deviceManagement/remoteAssistanceSettings": denied,
      "/beta/deviceManagement/dataProcessorServiceForWindowsFeaturesOnboarding": denied,
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Failed")
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata).toMatchObject({ Status: "Failed", Failures: 4, SkippedTypes: ["CompliancePolicySettings", "RemoteHelpSettings", "WindowsDataProcessorSettings"] })
  })

  it("writes the runbook's backup layout to local encrypted storage", async () => {
    const { engine, store, account, getToken } = setup()
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)

    expect(job.status).toBe("Completed")
    const names = (await store.list(account, "intune-backups")).map((b) => b.name.replace(/^backup-[\d-]+\//, ""))
    expect(names.sort()).toEqual([
      ".tenuvault-owner.json",
      "CompliancePolicies/Compliance.json",
      "CompliancePolicySettings/Compliance policy settings.json",
      "ConfigurationPolicies/Settings catalog.json",
      "DeviceConfigurations/Win_ BitLocker_Encryption (dc2).json",
      "DeviceConfigurations/Win_ BitLocker_Encryption.json",
      "RemoteHelpSettings/Remote Help settings.json",
      "WindowsDataProcessorSettings/Windows data processor settings.json",
      "metadata.json",
    ])
    const metadata = JSON.parse(
      (await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString(),
    ) as { ItemCounts: Record<string, number>; Status: string }
    expect(metadata.ItemCounts).toEqual({
      // Services that start off (Conditional Access) are not attempted while they are off for the tenant.
      ...Object.fromEntries(INTUNE_TYPES.filter((type) => !disabledFolders(DEFAULT_SELECTION).includes(type.folder)).map((type) => [type.folder, 0])),
      DeviceConfigurations: 2,
      CompliancePolicies: 1,
      CompliancePolicySettings: 1,
      ConfigurationPolicies: 1,
      RemoteHelpSettings: 1,
      WindowsDataProcessorSettings: 1,
      TotalPolicies: 7,
    })
    expect(metadata.Status).toBe("Success")
    const detail = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/CompliancePolicies/Compliance.json`)).data.toString())
    expect(detail).toEqual({ id: "cp1", detail: true, assignments: [], scheduledActionsForRule: [] })
    // Only the compliance settings are kept from the tenant-wide settings, under a fixed ID.
    const settings = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/CompliancePolicySettings/Compliance policy settings.json`)).data.toString())
    expect(settings).toEqual({ id: "CompliancePolicySettings", secureByDefault: false, deviceComplianceCheckinThresholdDays: 0, isScheduledActionEnabled: true, enhancedJailBreak: false })
    // Local storage needs no Azure Storage token.
    expect(getToken.mock.calls.every((call) => (call as string[])[2] !== "https://storage.azure.com/.default")).toBe(true)
  })

  it("retries throttled Graph requests and reports per-policy failures as warnings", async () => {
    let throttled = 0
    const graph = fakeGraph({
      "/beta/deviceManagement/deviceCompliancePolicies/cp1?$expand=scheduledActionsForRule($expand=scheduledActionConfigurations),assignments": () =>
        throttled++ === 0 ? new Response("", { status: 429, headers: { "retry-after": "0.001" } }) : Response.json({ id: "cp1", assignments: [], scheduledActionsForRule: [] }),
      "/beta/deviceManagement/configurationPolicies/sc1?$expand=settings": () =>
        Response.json({ error: { message: "SyntheticGraphErrorCanary" } }, { status: 403 }),
    })
    const { engine } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: localStorageAccountName(TENANT) }).id)
    expect(job.status).toBe("Completed")
    expect(job.progressMessage).toBe("Backup completed with 1 warning")
    expect(job.log.join("\n")).toMatch(/Could not back up "Settings catalog": Access denied by Microsoft Graph/)
    expect(job.log.join("\n")).toContain("HTTP 403")
    expect(JSON.stringify({ log: job.log, results: job.results })).not.toContain("SyntheticGraphErrorCanary")
    expect(throttled).toBe(2)
    // Progress views read the per type results instead of the log wording.
    const types = job.results!.types
    expect(types.find((type) => type.folder === "ConfigurationPolicies")).toMatchObject({ state: "saved", found: 1, saved: 0, failed: 1, errors: [expect.stringMatching(/^Item "Settings catalog": Access denied/)] })
    expect(types.find((type) => type.folder === "DeviceConfigurations")).toMatchObject({ state: "saved", found: 2, saved: 2, failed: 0 })
    expect(types.find((type) => type.folder === "CompliancePolicies")).toMatchObject({ state: "saved", saved: 1 })
    expect(types.filter((type) => type.state === "reading")).toEqual([])
    expect(types.some((type) => type.state === "empty")).toBe(true)
    expect(job.results!.totalPolicies).toBe(job.totalPolicies)
    expect(job.results!.warnings).toBe(1)
    expect(jobStatus(job).results).toBe(job.results)
  })

  it("records an unreadable type with its reason and lists retention notes as notices", async () => {
    const graph = fakeGraph({ "/beta/deviceManagement/deviceCompliancePolicies": () => Response.json({ error: { message: "Service unavailable" } }, { status: 400 }) })
    const { engine } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: localStorageAccountName(TENANT) }).id)
    expect(job.status).toBe("Completed")
    expect(job.results!.types.find((type) => type.folder === "CompliancePolicies")).toMatchObject({ state: "unreadable", reason: expect.any(String) })
    expect(job.results!.notices).toContainEqual({ level: "info", message: "Older backups were kept because this backup is incomplete." })
  })

  it("fails the job with the reason when Graph cannot be read", async () => {
    const graph = fakeGraph({ "/beta/deviceManagement/deviceConfigurations": () => new Response("", { status: 401 }) })
    const { engine } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: localStorageAccountName(TENANT) }).id)
    expect(job.status).toBe("Failed")
    expect(jobStatus(job)).toMatchObject({ isComplete: true, isSuccessful: false, progress: 100 })
  })

  it("stops with one clear error when sign-in is needed mid-backup", async () => {
    const { engine, getToken } = setup()
    let calls = 0
    getToken.mockImplementation(async () => {
      if (++calls > 4) throw new Error("Sign in again to continue.")
      return "token"
    })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: localStorageAccountName(TENANT) }).id)
    expect(job.status).toBe("Failed")
    expect(job.exception).toBe("Sign in again to continue.")
    expect(job.log.filter((line) => line.includes("Could not back up"))).toHaveLength(0)
  })

  it("refuses storage account names that are not Azure or local accounts", async () => {
    const { engine } = setup()
    for (const name of ["attacker.example/", "evil.com#", "UPPER"]) {
      const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: name }).id)
      expect(job.status).toBe("Failed")
      expect(job.exception).toMatch(/Invalid storage account name/)
    }
  })

  it("mirrors the runbook's file name rules", () => {
    expect(safeFileName('  Win: "Edge" <policy>  ')).toBe("Win_ _Edge_ _policy_")
    expect(safeFileName("a".repeat(250))).toHaveLength(200)
  })

  it("never truncates a file name in the middle of a surrogate pair", () => {
    // 199 letters plus an emoji puts the 200-unit cut inside the emoji's surrogate pair.
    const name = safeFileName(`${"a".repeat(199)}\u{1F600}${"b".repeat(10)}`)
    expect(() => encodeURIComponent(name)).not.toThrow()
  })

  it("keeps only the first copy when a list page repeats an item ID", async () => {
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations?page=2": Response.json({ value: [{ id: "dc1", displayName: "Win: BitLocker/Encryption" }] }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Completed")
    const files = (await store.list(account, "intune-backups")).filter((b) => b.name.includes("/DeviceConfigurations/"))
    expect(files).toHaveLength(1)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata.ItemCounts.DeviceConfigurations).toBe(1)
    expect(Object.keys(metadata.Items).filter((key) => key.startsWith("DeviceConfigurations/"))).toHaveLength(1)
    expect(metadata.ItemCounts.TotalPolicies).toBe(Object.keys(metadata.Items).length)
  })
})

describe("backup routes", () => {
  it("start the engine and report its progress", async () => {
    const { engine, account } = setup()
    const routes = backupRoutes(engine)
    const post = (path: string, body: object) =>
      routes[path]!.POST!(new NextRequest(`http://x${path}`, { method: "POST", body: JSON.stringify(body) }))

    expect((await post("/api/backup/start", { tenantId: TENANT })).status).toBe(400)
    const started = (await (await post("/api/backup/start", { tenantId: TENANT, appId: CLIENT, storageAccountName: account })).json()) as { jobId: string }
    expect(started.jobId).toMatch(/^desktop-/)
    await finished(engine, started.jobId)
    expect(await (await post("/api/backup/status", { jobId: started.jobId })).json()).toMatchObject({ isComplete: true, isSuccessful: true })
    expect((await post("/api/backup/status", { jobId: "unknown" })).status).toBe(404)
  })
})

describe("surfaceTokenErrors", () => {
  it("shows the identity error instead of a generic message", async () => {
    const response = Response.json(
      { error: "Failed to authenticate with Azure", details: JSON.stringify({ error: "interaction_required", error_description: "Sign in again as admin@contoso.com." }) },
      { status: 401 },
    )
    expect(await (await surfaceTokenErrors(response)).json()).toMatchObject({ error: "Sign in again as admin@contoso.com." })
  })

  it("leaves other responses alone", async () => {
    const ok = Response.json({ fine: true })
    expect(await surfaceTokenErrors(ok)).toBe(ok)
  })
})

describe("retention", () => {
  async function clockFixture(test: (fixture: {
    run: () => Promise<BackupJob>
    clocks: (wall: string, server?: string | "offline" | "missing") => void
    has: (folder: string) => Promise<boolean>
  }) => Promise<void>, old: string) {
    const root = mkdtempSync(join(tmpdir(), "tv-retention-clock-"))
    try {
      const store = new LocalBlobStore(root, [randomBytes(32)])
      const account = localStorageAccountName(TENANT)
      const container = "intune-backups"
      await store.createContainer(account, container)
      await store.put(account, container, `${old}/metadata.json`, Buffer.from(JSON.stringify({ TenantId: TENANT })), "application/json")
      let wall: Date
      let server: Date | "offline" | "missing"
      const graph = fakeGraph()
      // Prior versions kept a clock reading across restarts. Supply those dependencies so restoring
      // the old guard reproduces its behavior across runs with the same uptime after boot.
      const priorClock = { retentionClock: memoryStore(), uptime: () => 3600 }
      const run = () => {
        const engine = new BackupEngine({
          fetch: async (input, init) => {
            const request = new Request(input, init)
            const url = new URL(request.url)
            if (localAccountFromUrl(url)) return withServerDate(await handleLocalBlobRequest(store, request), wall)
            if (server === "offline") throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } })
            return server === "missing" ? graph(url) : withServerDate(graph(url), server)
          },
          getToken: async () => "token", retentionDays: () => 30,
          now: () => wall,
          ...priorClock,
        })
        return finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account,
          scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) } }).id)
      }
      await test({
        run,
        clocks: (device, source = device) => { wall = new Date(device); server = source === "offline" || source === "missing" ? source : new Date(source) },
        has: async folder => (await store.list(account, container, `${folder}/`)).length > 0,
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it("keeps backups on the first upgraded run with the device clock ahead", async () => {
    const recent = "backup-2026-09-20-120000"
    await clockFixture(async ({ clocks, run, has }) => {
      clocks("2026-10-29T12:00:00Z", "2026-09-24T12:00:00Z")
      const job = await run()
      expect(job.status).toBe("Completed")
      expect(await has(recent)).toBe(true)
      expect(job.log.join("\n")).toContain("differs from Microsoft's time by about 840.0 hours")
    }, recent)
  })

  it("resumes retention with a correct clock after a weekend off", async () => {
    const old = "backup-2026-09-01-120000"
    await clockFixture(async ({ clocks, run, has }) => {
      clocks("2026-09-30T12:00:00Z")
      await run()
      expect(await has(old)).toBe(true)
      clocks("2026-10-03T12:00:00Z")
      expect((await run()).log.join("\n")).toContain("Removed 1 backup older than 30 days.")
      expect(await has(old)).toBe(false)
    }, old)
  })

  it.each(["offline", "missing"] as const)("keeps backups when Microsoft's time is %s", async source => {
    const expired = "backup-2026-08-01-120000"
    await clockFixture(async ({ clocks, run, has }) => {
      clocks("2026-08-30T12:00:00Z")
      await run()
      expect(await has(expired)).toBe(true)
      clocks("2026-09-24T12:00:00Z", source)
      expect((await run()).log.join("\n")).toContain("could not verify the time with Microsoft")
      expect(await has(expired)).toBe(true)
    }, expired)
  })

  it("ignores and keeps a future-dated local backup until server time passes its date, then applies normal retention", async () => {
    const old = "backup-2026-08-01-120000"
    await clockFixture(async ({ clocks, run, has }) => {
      clocks("2026-10-29T12:00:00Z", "2026-09-24T12:00:00Z")
      const jumped = await run()
      expect(jumped.status).toBe("Completed")
      expect(await has(old)).toBe(true)
      const future = jumped.backupFolder!

      clocks("2026-09-24T13:00:00Z")
      const corrected = await run()
      expect(corrected.log.join("\n")).toContain("Removed 1 backup older than 30 days.")
      expect(await has(old)).toBe(false)
      expect(await has(future)).toBe(true)

      clocks("2026-12-01T12:00:00Z")
      const expired = await run()
      expect(expired.log.join("\n")).toContain("Removed 2 backups older than 30 days.")
      expect(await has(future)).toBe(false)
    }, old)
  })

  it("uses the most recent time observation by monotonic tick instead of the maximum Date", async () => {
    const root = mkdtempSync(join(tmpdir(), "tv-retention-tick-"))
    try {
      const store = new LocalBlobStore(root, [randomBytes(32)])
      const account = localStorageAccountName(TENANT)
      const container = "intune-backups"
      const old = "backup-2026-08-01-120000"
      await store.createContainer(account, container)
      await store.put(account, container, `${old}/metadata.json`, Buffer.from(JSON.stringify({ TenantId: TENANT })), "application/json")
      const graph = fakeGraph()
      let tick = 1000
      const spy = vi.spyOn(performance, "now").mockImplementation(() => { tick += 100; return tick })
      let graphCalls = 0
      try {
        const engine = new BackupEngine({
          fetch: async (input, init) => {
            const request = new Request(input, init)
            const url = new URL(request.url)
            if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, request)
            graphCalls++
            // First response carries a larger Date three hours ahead; later responses carry the real time.
            const observed = graphCalls === 1 ? new Date("2026-09-24T15:00:00Z") : new Date("2026-09-24T12:00:00Z")
            return withServerDate(graph(url), observed)
          },
          getToken: async () => "token",
          retentionDays: () => 30,
          now: () => new Date("2026-09-24T12:00:00Z"),
        })
        const job = await finished(engine, engine.start({
          tenantId: TENANT, clientId: CLIENT, storageAccountName: account,
          scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) },
        }).id)
        expect(graphCalls).toBeGreaterThan(1)
        expect(job.status).toBe("Completed")
        expect(job.log.join("\n")).toContain("Removed 1 backup older than 30 days.")
        expect(await store.list(account, container, `${old}/`)).toHaveLength(0)
      } finally {
        spy.mockRestore()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("extrapolates the most recent time observation to now using the monotonic tick", async () => {
    const root = mkdtempSync(join(tmpdir(), "tv-retention-extrapolate-"))
    try {
      const store = new LocalBlobStore(root, [randomBytes(32)])
      const account = localStorageAccountName(TENANT)
      const container = "intune-backups"
      // Not expired at 12:00:00Z, expired once extrapolated 20 minutes forward to 12:20:00Z.
      const borderline = "backup-2026-08-25-121000"
      await store.createContainer(account, container)
      await store.put(account, container, `${borderline}/metadata.json`, Buffer.from(JSON.stringify({ TenantId: TENANT })), "application/json")
      const graph = fakeGraph()
      let tick = 10_000
      let wall = new Date("2026-09-24T12:00:00Z")
      const spy = vi.spyOn(performance, "now").mockImplementation(() => tick)
      try {
        const engine = new BackupEngine({
          fetch: async (input, init) => {
            const request = new Request(input, init)
            const url = new URL(request.url)
            if (localAccountFromUrl(url)) {
              const response = await handleLocalBlobRequest(store, request)
              if (request.method === "PUT" && url.pathname.endsWith("/metadata.json")) {
                tick += 20 * 60_000
                wall = new Date("2026-09-24T12:20:00Z")
              }
              return response
            }
            tick += 10
            return withServerDate(graph(url), new Date("2026-09-24T12:00:00Z"))
          },
          getToken: async () => "token",
          retentionDays: () => 30,
          now: () => wall,
        })
        const job = await finished(engine, engine.start({
          tenantId: TENANT, clientId: CLIENT, storageAccountName: account,
          scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) },
        }).id)
        expect(job.status).toBe("Completed")
        expect(job.log.join("\n")).toContain("Removed 1 backup older than 30 days.")
        expect(await store.list(account, container, `${borderline}/`)).toHaveLength(0)
      } finally {
        spy.mockRestore()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(["429", "age", "redirected", "cross-origin"] as const)(
    "ignores Graph response Date when condition fails: %s",
    async condition => {
      const root = mkdtempSync(join(tmpdir(), "tv-retention-obs-"))
      try {
        const store = new LocalBlobStore(root, [randomBytes(32)])
        const account = localStorageAccountName(TENANT)
        const container = "intune-backups"
        const old = "backup-2026-08-01-120000"
        await store.createContainer(account, container)
        await store.put(account, container, `${old}/metadata.json`, Buffer.from(JSON.stringify({ TenantId: TENANT })), "application/json")
        const graph = fakeGraph()
        const wall = new Date("2026-09-24T12:00:00Z")
        let throttled = false
        const engine = new BackupEngine({
          fetch: async (input, init) => {
            const request = new Request(input, init)
            const url = new URL(request.url)
            if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, request)
            if (condition === "redirected") {
              if (init?.redirect === "error") throw new TypeError("Unexpected redirect: error")
              const response = withServerDate(graph(url), wall)
              Object.defineProperty(response, "redirected", { value: true })
              Object.defineProperty(response, "url", { value: url.href })
              return response
            }
            if (condition === "429") {
              if (!throttled) {
                throttled = true
                return withServerDate(new Response("", { status: 429, headers: { "retry-after": "0.001" } }), wall)
              }
              return graph(url)
            }
            if (condition === "age") {
              const response = withServerDate(graph(url), wall)
              response.headers.set("age", "30")
              return response
            }
            const response = withServerDate(graph(url), wall)
            Object.defineProperty(response, "url", { value: `https://other.example${url.pathname}` })
            return response
          },
          getToken: async () => "token",
          retentionDays: () => 30,
          now: () => wall,
        })
        const job = await finished(engine, engine.start({
          tenantId: TENANT, clientId: CLIENT, storageAccountName: account,
          scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) },
        }).id)
        expect(job.status, job.log.join("\n")).toBe("Completed")
        expect(job.log.join("\n")).toContain("could not verify the time with Microsoft")
        expect(await store.list(account, container, `${old}/`)).toHaveLength(1)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it("keeps retention in UTC when DST ends and the device changes time zone", async () => {
    const old = "backup-2026-10-02-065000"
    const original = process.env.TZ
    try {
      await clockFixture(async ({ clocks, run, has }) => {
        process.env.TZ = "America/New_York"
        clocks("2026-10-30T05:45:00Z")
        await run()
        expect(await has(old)).toBe(true)
        clocks("2026-11-01T05:45:00Z")
        expect((await run()).backupFolder).toBe("backup-2026-11-01-054500")
        expect(await has(old)).toBe(true)
        clocks("2026-11-01T06:15:00Z")
        expect((await run()).backupFolder).toBe("backup-2026-11-01-061500")
        expect(await has(old)).toBe(true)
        process.env.TZ = "Pacific/Auckland"
        clocks("2026-11-01T06:30:00Z")
        await run()
        expect(await has(old)).toBe(true)
        clocks("2026-11-01T07:00:00Z")
        expect((await run()).log.join("\n")).toContain("Removed 1 backup older than 30 days.")
        expect(await has(old)).toBe(false)
      }, old)
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })

  it("keeps older backups when a local encrypted policy disagrees with its manifest", async () => {
    const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-retention-")), [randomBytes(32)])
    const account = localStorageAccountName(TENANT)
    const container = "intune-backups"
    const old = "backup-2026-08-01-020000"
    const current = "backup-2026-09-24-120000"
    await store.createContainer(account, container)
    await store.put(account, container, `${old}/metadata.json`, Buffer.from("{}"), "application/json")
    await store.put(account, container, `${old}/CompliancePolicies/A.json`, Buffer.from("{}"), "application/json")
    const graph = fakeGraph()
    let replaced = false
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (!localAccountFromUrl(url)) return withServerDate(graph(url), new Date("2026-09-24T12:00:00Z"))
      const response = await handleLocalBlobRequest(store, request)
      if (request.method === "PUT" && url.pathname.endsWith(`${current}/metadata.json`) && response.ok) {
        const manifest = JSON.parse((await store.get(account, container, `${current}/metadata.json`)).data.toString())
        const [key, entry] = Object.entries<{ file: string }>(manifest.Items)[0]!
        await store.put(account, container, `${current}/${key.split("/")[0]}/${entry.file}`, Buffer.from('{"id":"different"}'), "application/json")
        replaced = true
      }
      return response
    }
    const engine = new BackupEngine({ fetch: fetchImpl, getToken: async () => "token", retentionDays: () => 30, now: () => new Date("2026-09-24T12:00:00Z") })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(replaced).toBe(true)
    expect(job.log.join("\n")).toContain("does not match its manifest")
    expect(await store.list(account, container, `${old}/`)).toHaveLength(2)
  })

  it("deletes backups older than the retention period after a backup, keeping newer ones", async () => {
    const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-retention-")), [randomBytes(32)])
    const account = localStorageAccountName(TENANT)
    await store.createContainer(account, "intune-backups")
    for (const folder of ["backup-2026-08-01-020000", "backup-2026-09-20-020000"]) {
      await store.put(account, "intune-backups", `${folder}/metadata.json`, Buffer.from("{}"), "application/json")
      await store.put(account, "intune-backups", `${folder}/CompliancePolicies/A.json`, Buffer.from("{}"), "application/json")
    }
    const graph = fakeGraph()
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      return localAccountFromUrl(url) ? handleLocalBlobRequest(store, request) : withServerDate(graph(url), new Date("2026-09-24T12:00:00Z"))
    }) as typeof fetch
    const engine = new BackupEngine({
      fetch: fetchImpl,
      getToken: async () => "token",
      retentionDays: () => 30,
      now: () => new Date("2026-09-24T12:00:00Z"),
    })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Completed")
    expect(job.log.join("\n")).toContain("Removed 1 backup older than 30 days.")
    const folders = new Set((await store.list(account, "intune-backups")).map((b) => b.name.split("/")[0]))
    expect([...folders].sort()).toEqual(["backup-2026-09-20-020000", "backup-2026-09-24-120000"])
  })
  it("keeps tier copies whole and prunes expired duplicates and warnings", async () => {
    const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-retention-")), [randomBytes(32)])
    const account = localStorageAccountName(TENANT)
    await store.createContainer(account, "intune-backups")
    const monthly = "backup-2026-07-20-120000"
    const yearly = "backup-2025-12-20-120000"
    const expired = [
      ["backup-2026-07-01-120000", "Success"],
      ["backup-2026-07-21-120000", "CompletedWithWarnings"],
      ["backup-2026-07-24-120000", "Success"],
      ["backup-2025-12-01-120000", "Success"],
      ["backup-2024-12-20-120000", "Success"],
    ]
    for (const [folder, Status] of [[monthly, "Success"], [yearly, "Succeeded"], ...expired]) {
      await store.put(account, "intune-backups", `${folder}/metadata.json`, Buffer.from(JSON.stringify({ TenantId: TENANT, Status, ...(folder === "backup-2026-07-24-120000" && { MaskedSecretItems: [{ Folder: "CompliancePolicies", Id: "A" }] }) })), "application/json")
      await store.put(account, "intune-backups", `${folder}/CompliancePolicies/A.json`, Buffer.from("{}"), "application/json")
    }
    const graph = fakeGraph()
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      return localAccountFromUrl(url) ? handleLocalBlobRequest(store, request) : withServerDate(graph(url), new Date("2026-09-24T12:00:00Z"))
    }) as typeof fetch
    const engine = new BackupEngine({
      fetch: fetchImpl,
      getToken: async () => "token",
      retentionDays: () => 30,
      retentionTiers: () => ({ retentionMonths: 1, retentionYears: 1 }),
      now: () => new Date("2026-09-24T12:00:00Z"),
    })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Completed")
    expect(job.log.join("\n")).toContain("Removed 5 backups older than 30 days.")
    expect(job.log.join("\n")).toContain("Kept 2 older backups for monthly or yearly retention.")
    const files = (await store.list(account, "intune-backups")).map((blob) => blob.name).sort()
    expect(files.filter((file) => !file.startsWith("backup-2026-09-24-120000/"))).toEqual([
      `${yearly}/CompliancePolicies/A.json`, `${yearly}/metadata.json`,
      `${monthly}/CompliancePolicies/A.json`, `${monthly}/metadata.json`,
    ])
  })
})

describe("retention and storage protection", () => {
  async function run(protectedName: string) {
    const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-retention-")), [randomBytes(32)])
    const account = localStorageAccountName(TENANT)
    await store.createContainer(account, "intune-backups")
    const old = "backup-2026-08-01-020000"
    await store.put(account, "intune-backups", `${old}/metadata.json`, Buffer.from(JSON.stringify({ Status: "Success", TenantId: TENANT })), "application/json")
    await store.put(account, "intune-backups", `${old}/CompliancePolicies/A.json`, Buffer.from("{}"), "application/json")
    await store.put(account, "intune-backups", `${old}/DeviceConfigurations/B.json`, Buffer.from("{}"), "application/json")
    const graph = fakeGraph()
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (request.method === "DELETE" && decodeURIComponent(url.pathname).endsWith(`${old}/${protectedName}`)) {
        return new Response("<Error><Code>BlobImmutableDueToPolicy</Code></Error>", { status: 409, headers: { "x-ms-error-code": "BlobImmutableDueToPolicy" } })
      }
      return localAccountFromUrl(url) ? handleLocalBlobRequest(store, request) : withServerDate(graph(url), new Date("2026-09-24T12:00:00Z"))
    }) as typeof fetch
    const engine = new BackupEngine({ fetch: fetchImpl, getToken: async () => "token", retentionDays: () => 30, now: () => new Date("2026-09-24T12:00:00Z") })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const left = (await store.list(account, "intune-backups")).map((b) => b.name).filter((name) => name.startsWith(old)).sort()
    return { job, left, old }
  }

  it("touches no policy file when the metadata of an old backup is protected", async () => {
    const { job, left, old } = await run("metadata.json")
    expect(job.log.join("\n")).toContain("Kept 1 older backup protected")
    expect(left).toEqual([`${old}/CompliancePolicies/A.json`, `${old}/DeviceConfigurations/B.json`, `${old}/metadata.json`])
  })

  it("removes the metadata first, so a partly deleted backup is not reported as complete", async () => {
    const { job, left, old } = await run("DeviceConfigurations/B.json")
    expect(job.log.join("\n")).toContain("Retention partly removed")
    expect(left).toEqual([`${old}/DeviceConfigurations/B.json`])
  })
})

describe("retention after incomplete backups", () => {
  it("keeps every older backup when the new backup has failures", async () => {
    const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-retention-")), [randomBytes(32)])
    const account = localStorageAccountName(TENANT)
    await store.createContainer(account, "intune-backups")
    await store.put(account, "intune-backups", "backup-2026-08-01-020000/metadata.json", Buffer.from("{}"), "application/json")
    const graph = fakeGraph({ "/beta/deviceManagement/deviceCompliancePolicies/cp1?$expand=scheduledActionsForRule($expand=scheduledActionConfigurations),assignments": () => Response.json({ error: { message: "Forbidden" } }, { status: 403 }) })
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      return localAccountFromUrl(url) ? handleLocalBlobRequest(store, request) : graph(url)
    }) as typeof fetch
    const engine = new BackupEngine({ fetch: fetchImpl, getToken: async () => "token", retentionDays: () => 30, now: () => new Date("2026-09-24T12:00:00Z") })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.log.join("\n")).toContain("Older backups were kept because this backup is incomplete.")
    expect((await store.list(account, "intune-backups")).some((b) => b.name.startsWith("backup-2026-08-01"))).toBe(true)
  })

  it("stores encrypted OMA-URI values, per-entry collections and selected properties", async () => {
    const graph = fakeGraph({
      "/beta/deviceManagement/deviceConfigurations": Response.json({ value: [{ id: "dc1", displayName: "Secret" }] }),
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": Response.json({
        id: "dc1",
        displayName: "Secret",
        omaSettings: [{ omaUri: "./x", isEncrypted: true, secretReferenceValueId: "s1", value: "****" }],
      }),
      "/beta/deviceManagement/deviceConfigurations/dc1/getOmaSettingPlainTextValue(secretReferenceValueId='s1')": Response.json({ value: "<enabled/>" }),
      "/beta/deviceManagement/groupPolicyConfigurations": Response.json({ value: [{ id: "gp1", displayName: "ADMX" }] }),
      "/beta/deviceManagement/groupPolicyConfigurations/gp1/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath)": Response.json({ value: [{ id: "dv1", enabled: true }] }),
      "/beta/deviceManagement/groupPolicyConfigurations/gp1/definitionValues/dv1/presentationValues?$expand=presentation($select=id,label)": Response.json({ value: [{ id: "pv1", value: "x" }] }),
      "/beta/deviceManagement/reusablePolicySettings": Response.json({ value: [{ id: "r1", displayName: "Reusable" }] }),
    })
    const { engine, store, account } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const read = async (name: string) => JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/${name}`)).data.toString())
    expect((await read("DeviceConfigurations/Secret.json")).omaSettings[0].value).toBe("<enabled/>")
    expect((await read("GroupPolicyConfigurations/ADMX.json")).definitionValues).toEqual([{ id: "dv1", enabled: true, presentationValues: [{ id: "pv1", value: "x" }] }])
    const fetched = (engine as unknown as { deps: { fetch: { mock: { calls: unknown[][] } } } }).deps.fetch.mock.calls.map((call) => decodeURIComponent(String(call[0])))
    expect(fetched.some((url) => url.includes("reusablePolicySettings/r1?$select=id,displayName,description,settingDefinitionId,settingInstance"))).toBe(true)
  })

  it("keeps a backup with masked OMA values and no failures eligible as a successful backup", async () => {
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/deviceConfigurations": Response.json({ value: [{ id: "dc1", displayName: "Masked" }] }),
      "/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments": Response.json({
        id: "dc1", displayName: "Masked",
        omaSettings: [{ omaUri: "./x", isEncrypted: true, secretReferenceValueId: "s1", value: "****" }],
      }),
      "/beta/deviceManagement/deviceConfigurations/dc1/getOmaSettingPlainTextValue(secretReferenceValueId='s1')": Response.json({}, { status: 403 }),
    }), undefined, () => ({ mode: "app-only", graph: async () => "reader-token", storage: async () => "reader-token" }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account, trigger: "scheduled" }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata).toMatchObject({ Status: "Success", Failures: 0, MaskedSecretItems: [expect.objectContaining({ Id: "dc1" })] })
    expect(job.results?.warnings).toBe(1)
  })

  it("skips a newly supported type the app registration has no permission for, without blocking retention", async () => {
    const graph = fakeGraph({ "/beta/deviceManagement/deviceManagementScripts": () => Response.json({ error: { code: "Forbidden" } }, { status: 403 }) })
    const { engine, store, account } = setup(graph)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.progressMessage).toBe("Backup completed successfully")
    expect(job.log.join("\n")).toContain("Skipped Windows PowerShell scripts (HTTP 403, Forbidden): access was denied.")
    expect(job.results!.types.find((type) => type.folder === "PowerShellScripts")).toMatchObject({ state: "skipped", reason: expect.stringMatching(/^Access was denied\./) })
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata).toMatchObject({ Status: "Success", Failures: 0, SkippedTypes: ["PowerShellScripts"] })
    expect(metadata.Outcomes).toContainEqual(expect.objectContaining({ Folder: "PowerShellScripts", Outcome: "skipped", Status: 403, Code: "Forbidden" }))
    expect(manifestCoverage(metadata).notReadReasons?.PowerShellScripts).toContain("(HTTP 403, Forbidden) Access was denied.")
  })

  it("backs up administrative templates with paged assignments, definitions and presentation values", async () => {
    const base = "/beta/deviceManagement/groupPolicyConfigurations"
    const next = (path: string) => `https://graph.microsoft.com${path}`
    const presentation = (id: string, value: string) => ({
      id, "@odata.type": "#microsoft.graph.groupPolicyPresentationValueText",
      value, presentation: { id: `definition-${id}`, label: "Text" },
    })
    const pages: Record<string, unknown> = {
      [base]: { value: [{ id: "gp1", displayName: "Template" }], "@odata.nextLink": next(`${base}?page=2`) },
      [`${base}?page=2`]: { value: [{ id: "gp2", displayName: "Empty template" }] },
      [`${base}/gp1?$expand=assignments`]: {
        id: "gp1", displayName: "Template", assignments: [{ id: "a1" }],
        "assignments@odata.nextLink": next(`${base}/gp1/assignments?page=2`),
      },
      [`${base}/gp1/assignments?page=2`]: { value: [{ id: "a2" }] },
      [`${base}/gp1/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath)`]: {
        value: [{ id: "dv1", enabled: true, configurationType: "policy", definition: { id: "def1", categoryPath: null } }],
        "@odata.nextLink": next(`${base}/gp1/definitionValues?page=2`),
      },
      [`${base}/gp1/definitionValues?page=2`]: {
        value: [{ id: "dv2", enabled: false, configurationType: "policy", definition: { id: "def2" } }],
      },
      [`${base}/gp1/definitionValues/dv1/presentationValues?$expand=presentation($select=id,label)`]: {
        value: [presentation("pv1", "First")],
        "@odata.nextLink": next(`${base}/gp1/definitionValues/dv1/presentationValues?page=2`),
      },
      [`${base}/gp1/definitionValues/dv1/presentationValues?page=2`]: { value: [presentation("pv2", "Second")] },
      [`${base}/gp1/definitionValues/dv2/presentationValues?$expand=presentation($select=id,label)`]: { value: [] },
      [`${base}/gp2?$expand=assignments`]: { id: "gp2", displayName: "Empty template", assignments: [] },
      [`${base}/gp2/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath)`]: { value: [] },
    }
    const { engine, store, account } = setup(fakeGraph(Object.fromEntries(
      Object.entries(pages).map(([path, body]) => [path, Response.json(body)]),
    )))
    // The default scope must include templates, without opting in explicitly.
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const read = async (file: string) => JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/${file}`)).data.toString())
    expect(await read("GroupPolicyConfigurations/Template.json")).toEqual({
      id: "gp1", displayName: "Template", assignments: [{ id: "a1" }, { id: "a2" }],
      definitionValues: [
        { id: "dv1", enabled: true, configurationType: "policy", definition: { id: "def1", categoryPath: null }, presentationValues: [presentation("pv1", "First"), presentation("pv2", "Second")] },
        { id: "dv2", enabled: false, configurationType: "policy", definition: { id: "def2" }, presentationValues: [] },
      ],
    })
    expect(await read("GroupPolicyConfigurations/Empty template.json")).toMatchObject({ assignments: [], definitionValues: [] })
    expect(await read("metadata.json")).toMatchObject({ Status: "Success", ItemCounts: { GroupPolicyConfigurations: 2 } })
  })

  it.each(["list", "definitions", "presentations"])("reports an incomplete backup when administrative template %s cannot be read", async (stage) => {
    const base = "/beta/deviceManagement/groupPolicyConfigurations"
    const definitions = `${base}/gp1/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath)`
    const presentations = `${base}/gp1/definitionValues/dv1/presentationValues?$expand=presentation($select=id,label)`
    const { engine, store, account } = setup(fakeGraph({
      [base]: Response.json({ value: [{ id: "gp1", displayName: "Template" }] }),
      [definitions]: Response.json({ value: [{ id: "dv1", enabled: true, definition: { id: "def1" } }] }),
      [stage === "list" ? base : stage === "definitions" ? definitions : presentations]:
        () => Response.json({ error: { code: "Forbidden", message: "Access denied" } }, { status: 403 }),
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata).toMatchObject({
      Status: "CompletedWithWarnings", Failures: 1, SkippedTypes: [],
      FailedTypes: stage === "list" ? ["GroupPolicyConfigurations"] : [],
      ItemCounts: { GroupPolicyConfigurations: 0 },
    })
    expect(job.log.join("\n")).toContain("Older backups were kept because this backup is incomplete.")
    expect((await store.list(account, "intune-backups")).some((blob) => blob.name.includes("/GroupPolicyConfigurations/"))).toBe(false)
  })
})

describe("consecutive authorization failures", () => {
  const GUIDANCE = "Check that your account has an Intune role and the app registration has the Intune permissions."

  it("aborts after the limit of identical status failures and resets on success or a different status", () => {
    const circuit = new NetworkCircuit(100)
    for (let i = 0; i < CONSECUTIVE_AUTH_FAILURE_LIMIT - 1; i++) circuit.authFailed("Microsoft Graph", 403, GUIDANCE)
    circuit.succeeded("Microsoft Graph")
    for (let i = 0; i < CONSECUTIVE_AUTH_FAILURE_LIMIT - 1; i++) circuit.authFailed("Microsoft Graph", 403, GUIDANCE)
    expect(circuit.signal.aborted).toBe(false)
    circuit.authFailed("Microsoft Graph", 401, GUIDANCE)
    for (let i = 0; i < CONSECUTIVE_AUTH_FAILURE_LIMIT - 1; i++) circuit.authFailed("Microsoft Graph", 403, GUIDANCE)
    expect(circuit.signal.aborted).toBe(false)
    expect(() => circuit.authFailed("Microsoft Graph", 403, GUIDANCE)).toThrow(GUIDANCE)
    expect(circuit.signal.aborted).toBe(true)
  })

  it("stops reading further policies after repeated Graph 403 responses", async () => {
    let attempts = 0
    const denied = () => {
      attempts++
      return Response.json({ error: { message: "Forbidden" } }, { status: 403 })
    }
    const overrides: Record<string, () => Response> = {
      "/beta/deviceManagement/deviceConfigurations": () =>
        Response.json({ value: Array.from({ length: 8 }, (_, i) => ({ id: `dc${i + 1}`, displayName: `Policy ${i + 1}` })) }),
    }
    for (let i = 1; i <= 8; i++) overrides[`/beta/deviceManagement/deviceConfigurations/dc${i}?$expand=assignments`] = denied
    const { engine, account } = setup(fakeGraph(overrides), 1)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Failed")
    expect(job.exception).toContain(GUIDANCE)
    expect(attempts).toBe(CONSECUTIVE_AUTH_FAILURE_LIMIT)
  })

  it("does not abort when successes are interleaved with Graph 403 responses", async () => {
    let attempts = 0
    const overrides: Record<string, () => Response> = {
      "/beta/deviceManagement/deviceConfigurations": () =>
        Response.json({ value: Array.from({ length: 8 }, (_, i) => ({ id: `dc${i + 1}`, displayName: `Policy ${i + 1}` })) }),
    }
    for (let i = 1; i <= 8; i++) {
      const index = i
      overrides[`/beta/deviceManagement/deviceConfigurations/dc${index}?$expand=assignments`] = () => {
        attempts++
        return index % 2 === 1 ? Response.json({ error: { message: "Forbidden" } }, { status: 403 }) : Response.json({ id: `dc${index}`, detail: true })
      }
    }
    const { engine, account } = setup(fakeGraph(overrides), 1)
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Completed")
    expect(job.exception).toBeUndefined()
    expect(attempts).toBe(8)
  })

  it("still skips types the app registration has no permission for instead of aborting", async () => {
    const denied = () => Response.json({ error: { message: "Forbidden" } }, { status: 403 })
    const { engine, store, account } = setup(fakeGraph({
      "/beta/deviceManagement/reusablePolicySettings": denied,
      "/beta/deviceManagement/hardwareConfigurations": denied,
      "/beta/deviceManagement/deviceComplianceScripts": denied,
      "/beta/deviceManagement/intents": denied,
      "/beta/deviceManagement/deviceManagementScripts": denied,
      "/beta/deviceManagement/deviceShellScripts": denied,
    }))
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)
    expect(job.status).toBe("Completed")
    expect(job.progressMessage).toBe("Backup completed successfully")
    const metadata = JSON.parse((await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)).data.toString())
    expect(metadata.SkippedTypes).toHaveLength(6)
    expect(metadata).toMatchObject({ Status: "Success", Failures: 0 })
  })

  it("stops writing further policies after repeated storage 403 responses", async () => {
    let attempts = 0
    const graph = fakeGraph({
      "/beta/deviceManagement/deviceConfigurations": Response.json({
        value: Array.from({ length: 8 }, (_, i) => ({ id: `dc${i + 1}`, displayName: `Policy ${i + 1}` })),
      }),
    })
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "graph.microsoft.com") return graph(url)
      if (url.searchParams.get("restype") === "container") return new Response(null, { status: 201 })
      if (url.pathname.endsWith(".tenuvault-owner.json")) return new Response(null, { status: 201 })
      attempts++
      return new Response("<Error><Code>AuthorizationPermissionMismatch</Code><Message>denied</Message></Error>", { status: 403 })
    }) as typeof fetch
    const engine = new BackupEngine({ fetch: fetchImpl, getToken: async () => "token", concurrency: 1 })
    const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "example" }).id)
    expect(job.status).toBe("Failed")
    expect(job.exception).toContain("Storage Blob Data Contributor")
    expect(attempts).toBe(CONSECUTIVE_AUTH_FAILURE_LIMIT)
  })
})

describe("verifyStorageAccess", () => {
  const storageFailure = (code: string) => async () =>
    new Response(`<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>denied</Message></Error>`, { status: 403 })

  it("names the missing role when Azure RBAC denies the write", async () => {
    const outcome = verifyStorageAccess(storageFailure("AuthorizationPermissionMismatch") as typeof fetch, "contoso", async () => "token")
    await expect(outcome).rejects.toThrow(/Storage Blob Data Contributor/)
  })

  it("points at the storage firewall when network rules reject the request", async () => {
    const outcome = verifyStorageAccess(storageFailure("AuthorizationFailure") as typeof fetch, "contoso", async () => "token")
    await expect(outcome).rejects.toThrow(/networking settings/)
  })
})
it('keeps decrypted OMA-URI secrets readable in plain Azure backups, so a restore puts them back', async () => {
  const { legacyAzureReader } = await import('../src/main/storage/azure-seal')
  const uploads: { url: URL; body: Buffer; type: string | null }[] = []
  const graph = fakeGraph({
    '/beta/deviceManagement/deviceConfigurations': Response.json({ value: [{ id: 'dc1', displayName: 'Secret' }] }),
    '/beta/deviceManagement/deviceConfigurations/dc1?$expand=assignments': Response.json({ id: 'dc1', displayName: 'Secret', omaSettings: [{ omaUri: './x', isEncrypted: true, secretReferenceValueId: 's1', value: '****' }] }),
    "/beta/deviceManagement/deviceConfigurations/dc1/getOmaSettingPlainTextValue(secretReferenceValueId='s1')": Response.json({ value: 'dummy-oma-secret' }),
  })
  const fetch = legacyAzureReader(async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url)
    if (url.hostname === 'graph.microsoft.com') return graph(url)
    if (request.method === 'PUT' && url.pathname.startsWith('/intune-backups/')) uploads.push({ url, body: Buffer.from(await request.arrayBuffer()), type: request.headers.get('content-type') })
    return new Response(null, { status: 201 })
  }, () => { throw new Error('no key is used for Azure writes') })
  const engine = new BackupEngine({ fetch, getToken: async () => 'storage-token' })
  const job = await finished(engine, engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: 'example' }).id)
  expect(job.status).toBe('Completed')
  expect(uploads.length).toBeGreaterThan(0)
  expect(uploads.every(item => item.type === 'application/json' && !item.body.subarray(0, 5).equals(Buffer.from('TVAZ1')))).toBe(true)
  const secret = uploads.find(item => item.url.pathname.endsWith('/DeviceConfigurations/Secret.json'))!
  expect(JSON.parse(secret.body.toString()).omaSettings[0].value).toBe('dummy-oma-secret')
})

it("fails the backup when all three manifest PUT acknowledgements are lost", async () => {
  const { store } = setup()
  const account = localStorageAccountName(TENANT)
  const graph = fakeGraph()
  let puts = 0
  let readbacks = 0
  const onFinished = vi.fn()
  const engine = new BackupEngine({
    getToken: async () => "token",
    onFinished,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "graph.microsoft.com") return graph(url)
      if (url.pathname.endsWith("/metadata.json")) {
        if (request.method === "PUT") {
          puts++
          await handleLocalBlobRequest(store, request)
          throw new TypeError("Manifest acknowledgement lost")
        }
        readbacks++
      }
      return handleLocalBlobRequest(store, request)
    },
  })
  const job = await engine.waitForJob(engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }))
  expect(job).toMatchObject({ status: "Failed", exception: "Manifest acknowledgement lost" })
  expect(scheduledResult(job).status).toBe("Failed")
  expect(onFinished).toHaveBeenCalledTimes(1)
  expect(onFinished.mock.calls[0]?.[0]).toMatchObject({ status: "Failed" })
  expect(puts).toBe(3)
  expect(readbacks).toBe(0)
  const { data } = await store.get(account, "intune-backups", `${job.backupFolder}/metadata.json`)
  expect(JSON.parse(data.toString())).toMatchObject({ RunId: job.id, TenantId: TENANT, Status: "Success" })
})

it("reports a definitively rejected desktop manifest as failed without attempting a second manifest", async () => {
  const { store, account } = setup()
  const graph = fakeGraph()
  const manifestPuts = vi.fn(() => new Response(null, { status: 403 }))
  const engine = new BackupEngine({
    getToken: async () => "token",
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "graph.microsoft.com") return graph(url)
      if (request.method === "PUT" && url.pathname.endsWith("/metadata.json")) return manifestPuts()
      return handleLocalBlobRequest(store, request)
    },
  })
  const job = await engine.waitForJob(engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }))
  expect(job.status).toBe("Failed")
  expect(job.commitUnconfirmed).toBeUndefined()
  expect(manifestPuts).toHaveBeenCalledTimes(1)
})
