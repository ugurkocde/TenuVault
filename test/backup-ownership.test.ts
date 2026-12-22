import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { containerProperties } from "./fixtures/container-properties"
import { createHash } from "node:crypto"
import type { RetentionProgressStore } from "../src/main/backup/retention-progress"
import { RetentionBudget, RetentionBudgetError, type RetentionLimits } from "../src/main/backup/retention-budget"
import { afterEach, describe, expect, it, vi } from "vitest"
import JSZip from "jszip"
import { NextRequest } from "next/server"
import { BackupEngine } from "../src/main/backup/engine"
import { BlobWriter } from "../src/main/backup/blob-writer"
import { verifyHalf } from "../src/main/backup/retention-verification"
import { backupStoragePath, untrustedTimeMarker } from "../src/shared/backup-storage"
import { indexPath } from "../src/shared/large-backup"
import { legacyAzureReader, legacyRecoveryFingerprint, registerStorageToken } from "../src/main/storage/azure-seal"
import { LEGACY_SEALED_MESSAGE } from "../src/shared/legacy-sealed"
import { sealLegacyAzure } from "./legacy-seal"
import { endlessBody, memoryStore, withServerDate } from "./helpers"
import { POST as listBackups } from "../src/portal/app/api/list-backups/route"
import { POST as downloadBackup } from "../src/portal/app/api/download-backup/route"
import { reviewArchive } from "../src/main/backup/archive"
import { BACKUP_OWNER_FILE } from "../src/shared/constants"
import { retentionBackupTime, savedRetentionPolicy, selectRetentionTiers, type RetentionPolicy } from "../src/shared/backup-retention"
import { effectiveRetentionDays, type Plan } from "../src/shared/plans"
import type { BackupSummary } from "../src/portal/components/backup/types"
import { INTUNE_TYPES } from "../src/shared/intune/registry"

const TENANT = "11111111-1111-1111-1111-111111111111"
const OTHER = "33333333-3333-3333-3333-333333333333"
const master = Buffer.alloc(32, 4)
const base = "https://contoso.blob.core.windows.net/intune-backups/"
const now = new Date("2026-10-12T12:00:00Z")
const old = "backup-2026-10-12-050000/"
const request = {
  tenantId: TENANT,
  clientId: "client",
  storageAccountName: "contoso",
  scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== "DeviceConfigurations").map(type => type.folder) },
}
const owner = { Source: "TenuVault Desktop", TenantId: TENANT }
const oldPolicy = { id: "old" }
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const items = { "DeviceConfigurations/old": { file: "Old.json", sha256: sha256(oldPolicy) } }
const completeManifest = { TenantId: TENANT, Status: "Success", Items: items, Scope: { Included: ["DeviceConfigurations"] } }

function setup(options: { retention?: number | (() => number); tiers?: RetentionPolicy; count?: number; limits?: RetentionLimits; progress?: RetentionProgressStore; serverTime?: () => Date | null; graphTime?: () => Date | null; override?: (url: URL, request: Request) => Response | Promise<Response> | undefined } = {}) {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const saved = new Map<string, Buffer>()
  const calls: Array<{ name: string; request: Request }> = []
  const etag = (name: string) => options.progress && saved.has(name) ? `"${createHash("sha256").update(saved.get(name)!).digest("hex")}"` : '"fixture"'
  const wireFetch: typeof fetch = async (input, init) => {
    const sent = new Request(input, init), url = new URL(sent.url)
    const name = decodeURIComponent(url.pathname.slice("/intune-backups/".length))
    calls.push({ name, request: sent })
    const overridden = options.override?.(url, sent)
    if (overridden) return overridden
    if (url.hostname === "graph.microsoft.com") {
      if (url.pathname.endsWith("/deviceCompliancePolicies")) return Response.json({ value: [] })
      return url.pathname.endsWith("/deviceConfigurations")
        ? Response.json({ value: Array.from({ length: options.count ?? 0 }, (_, index) => ({ id: `p${index}`, displayName: `Policy ${index}` })) })
        : Response.json({ id: url.pathname.split("/").at(-1), assignments: [] })
    }
    const properties = containerProperties(url, sent.method)
    if (properties) return properties
    if (url.searchParams.get("comp") === "list") {
      const names = [...saved.keys()].filter(name => name.startsWith(url.searchParams.get("prefix") ?? ""))
      const entries = url.searchParams.has("delimiter")
        ? [...new Set(names.map(name => name.includes("/") ? `${name.split("/")[0]}/` : name))].map(name => name.endsWith("/") ? `<BlobPrefix><Name>${name}</Name></BlobPrefix>` : `<Blob><Name>${name}</Name></Blob>`)
        : names.map(name => `<Blob><Name>${name}</Name><Properties><Etag>${etag(name)}</Etag></Properties></Blob>`)
      return new Response(`<EnumerationResults><Blobs>${entries.join("")}</Blobs><NextMarker /></EnumerationResults>`)
    }
    if (sent.method === "PUT") {
      if (!url.search) saved.set(name, Buffer.from(await sent.arrayBuffer()))
      return new Response(null, { status: 201 })
    }
    if (sent.method === "DELETE") {
      saved.delete(name)
      return new Response(null, { status: 202 })
    }
    return new Response(sent.method === "HEAD" || !saved.has(name) ? null : new Uint8Array(saved.get(name)!), { status: saved.has(name) ? 200 : 404, headers: { etag: etag(name) } })
  }
  registerStorageToken("token", TENANT)
  const keys = [master]
  const fetch = legacyAzureReader(async (input, init) => {
    const response = await wireFetch(input, init)
    const url = new URL(input instanceof Request ? input.url : input)
    const serverTime = url.hostname === "graph.microsoft.com"
      ? (options.graphTime ? options.graphTime() : options.serverTime ? options.serverTime() : now)
      : url.hostname === "contoso.blob.core.windows.net"
        ? (options.serverTime ? options.serverTime() : now)
        : null
    return serverTime && !response.headers.has("date") ? withServerDate(response, serverTime) : response
  }, () => keys)
  const createEngine = () => new BackupEngine({ fetch, getToken: async () => { registerStorageToken("token", TENANT); return "token" },
    retentionDays: () => typeof options.retention === "function" ? options.retention() : options.retention ?? 30, retentionTiers: () => options.tiers ?? {}, retentionLimits: options.limits, retentionProgress: options.progress,
    recoveryKeyFingerprint: () => legacyRecoveryFingerprint(keys) })
  const engine = createEngine()
  /** A plain blob, as this version writes, or one sealed by an earlier version with `key`. */
  function seed(name: string, value: unknown, sealed = false, key = master) {
    const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value))
    saved.set(name, sealed ? sealLegacyAzure(body, key, TENANT, new URL(`${base}${name}`)) : body)
  }
  function folder(prefix: string, marker: unknown = owner, sealed = false) {
    seed(`${prefix}DeviceConfigurations/Old.json`, oldPolicy, sealed)
    if (marker !== null) seed(`${prefix}${BACKUP_OWNER_FILE}`, marker, sealed)
  }
  return { engine, createEngine, fetch, saved, calls, seed, folder, keys }
}

async function complete(engine: BackupEngine, scope = request.scope) {
  const job = engine.start({ ...request, scope })
  await engine.waitForJob(job)
  await vi.advanceTimersByTimeAsync(0)
  expect(job.status, job.log.join("\n")).toBe("Completed")
  return job
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe("backup folder ownership", () => {
  it("writes plain ownership before policy uploads, even when retention keeps everything", async () => {
    const { engine, saved, calls } = setup({ count: 1, retention: 0 })
    const job = await complete(engine)
    const name = `${job.backupFolder}/${BACKUP_OWNER_FILE}`
    for (const blob of [name, `${job.backupFolder}/DeviceConfigurations/Policy 0.json`, `${job.backupFolder}/metadata.json`]) {
      expect(saved.get(blob)!.subarray(0, 5).toString()).not.toBe("TVAZ1")
      expect(() => JSON.parse(saved.get(blob)!.toString())).not.toThrow()
    }
    expect(JSON.parse(saved.get(name)!.toString())).toEqual({ ...owner, RunId: job.id })
    expect(JSON.parse(saved.get(`${job.backupFolder}/metadata.json`)!.toString())).toMatchObject({ TenantId: TENANT, Status: "Success" })
    const putRequests = calls.filter(call => call.request.method === "PUT" && !new URL(call.request.url).search)
    for (const call of putRequests) expect(call.request.headers.get("content-type")).toBe("application/json")
    const puts = calls.filter(call => call.request.method === "PUT" && !new URL(call.request.url).search).map(call => call.name)
    expect(puts).toEqual([name, `${job.backupFolder}/DeviceConfigurations/Policy 0.json`, `${job.backupFolder}/metadata.json`])
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([false, true])("reads a plain or legacy sealed ownership marker (sealed: %s)", async sealed => {
    const { fetch, folder } = setup()
    folder(old, owner, sealed)
    const response = await fetch(`${base}${old}${BACKUP_OWNER_FILE}`, { headers: { Authorization: "Bearer token" } })
    expect(response.headers.get("x-tenuvault-authenticated")).toBeNull()
    expect(await response.json()).toEqual(owner)
  })

  it.each(["key", "tenant", "path", "ciphertext"])("names the missing key for legacy sealed ownership with an invalid %s", async mismatch => {
    const { fetch, saved } = setup()
    const name = `${old}${BACKUP_OWNER_FILE}`
    const raw = sealLegacyAzure(Buffer.from(JSON.stringify(owner)), mismatch === "key" ? Buffer.alloc(32, 9) : master, mismatch === "tenant" ? OTHER : TENANT, new URL(`${base}${mismatch === "path" ? "another-folder/" + BACKUP_OWNER_FILE : name}`))
    if (mismatch === "ciphertext") raw[raw.length - 1] = raw[raw.length - 1]! ^ 1
    saved.set(name, raw)
    await expect(fetch(`${base}${name}`, { headers: { Authorization: "Bearer token" } })).rejects.toThrow(LEGACY_SEALED_MESSAGE)
  })

  it("records a cancelled folder as cancelled and keeps it through a later complete backup within retention", async () => {
    let hanging = true
    const { engine, saved, calls } = setup({ count: 1, override: url => {
      if (hanging && url.hostname === "graph.microsoft.com" && !url.pathname.endsWith("/deviceConfigurations")) return new Promise(() => {})
    } })
    const cancelled = engine.start(request)
    await vi.advanceTimersByTimeAsync(0)
    const marker = `${cancelled.backupFolder}/${BACKUP_OWNER_FILE}`
    expect(saved.has(marker)).toBe(true)
    engine.cancel(cancelled.id)
    await engine.waitForJob(cancelled)
    expect(cancelled.status).toBe("Cancelled")
    const manifest = `${cancelled.backupFolder}/metadata.json`
    expect(JSON.parse(saved.get(manifest)!.toString())).toMatchObject({ Status: "Cancelled", TenantId: TENANT, Trigger: "manual", ItemCounts: { TotalPolicies: 0 }, Error: cancelled.exception })
    expect(cancelled.log.join("\n")).toContain("Recorded this backup as cancelled.")
    hanging = false
    const original = new Map(saved)
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 + 1000)
    await complete(engine)
    for (const [name, body] of original) expect(saved.get(name)).toEqual(body)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
  })

  it("removes a failed backup past the retention period, payload first and ownership last", async () => {
    const { engine, saved, calls, seed, folder } = setup()
    const expired = "backup-2026-08-01-020000/"
    folder(expired)
    seed(`${expired}metadata.json`, { TenantId: TENANT, Status: "Failed", Failures: 0, Scope: { Excluded: [] }, Items: items, ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 } })
    await complete(engine)
    expect([...saved.keys()].some(name => name.startsWith(expired))).toBe(false)
    expect(calls.filter(call => call.request.method === "DELETE").map(call => call.name)).toEqual([`${expired}DeviceConfigurations/Old.json`, `${expired}metadata.json`, `${expired}${BACKUP_OWNER_FILE}`])
  })

  it.each([old, "backup-2026-08-01-020000/"])("leaves manifestless folder %s untouched with valid same-tenant ownership", async prefix => {
    const { engine, saved, calls, folder } = setup()
    folder(prefix, { ...owner, TenantId: TENANT.toUpperCase() })
    const marker = `${prefix}${BACKUP_OWNER_FILE}`
    expect(JSON.parse(saved.get(marker)!.toString())).toEqual({ ...owner, TenantId: TENANT.toUpperCase() })
    const original = new Map(saved)
    await complete(engine)
    for (const [name, body] of original) expect(saved.get(name)).toEqual(body)
    expect(saved.has(`${prefix}metadata.json`)).toBe(false)
    // Retention reads the marker of a folder without a manifest to know who uses the container, and changes nothing.
    expect(calls.filter(call => call.name.startsWith(prefix)).map(call => [call.request.method, call.name])).toEqual([["GET", `${prefix}metadata.json`], ["GET", `${prefix}${BACKUP_OWNER_FILE}`]])
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("preserves manifestless folders with missing, foreign or unreadable ownership", async () => {
    const { engine, saved, folder } = setup()
    const cases = [
      ["backup-2026-08-01-020000/", null, false],
      ["backup-2026-08-02-020000/", { ...owner, TenantId: OTHER }, false],
      ["backup-2026-08-03-020000/", { ...owner, Source: "Another app" }, false],
      ["backup-2026-08-04-020000/", owner, true],
      ["backup-2026-08-05-020000/", "invalid json", false],
    ] as const
    for (const [prefix, marker, sealed] of cases) folder(prefix, marker, sealed)
    const broken = "backup-2026-08-06-020000/"
    folder(broken)
    const name = `${broken}${BACKUP_OWNER_FILE}`
    saved.set(name, sealLegacyAzure(Buffer.from(JSON.stringify(owner)), Buffer.alloc(32, 9), TENANT, new URL(`${base}${name}`)))
    const original = new Map(saved)
    await complete(engine)
    for (const [name, body] of original) expect(saved.get(name)).toEqual(body)
  })

  it("keeps just the unreadable legacy backup when the other backups can be verified", async () => {
    const { engine, saved, seed, folder } = setup()
    const plain = "backup-2026-08-01-020000/", legacy = "backup-2026-08-02-020000/", unopenable = "backup-2026-08-03-020000/"
    const manifest = { TenantId: TENANT, Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } }
    folder(plain)
    seed(`${plain}metadata.json`, manifest)
    folder(legacy, owner, true)
    seed(`${legacy}metadata.json`, manifest, true)
    folder(unopenable, owner, true)
    seed(`${unopenable}metadata.json`, manifest, true, Buffer.alloc(32, 9))
    const kept = [...saved.entries()].filter(([name]) => name.startsWith(unopenable))
    const job = await complete(engine)
    expect([...saved.keys()].some(name => name.startsWith(plain) || name.startsWith(legacy))).toBe(false)
    for (const [name, body] of kept) expect(saved.get(name)).toEqual(body)
    expect(job.log.join("\n")).toContain(`Could not read the metadata of 1 older backup: ${LEGACY_SEALED_MESSAGE.replace(/\.$/, "")}. Older backups were left in place.`)
  })

  it("never deletes another tenant's untagged backup when a damaged manifest sits in the container", async () => {
    const { engine, saved, seed, folder } = setup()
    const damaged = "backup-2026-08-01-020000/", theirs = "backup-2026-08-02-020000/"
    folder(damaged)
    saved.set(`${damaged}metadata.json`, Buffer.from("{ not json"))
    folder(theirs, { ...owner, TenantId: OTHER })
    seed(`${theirs}metadata.json`, { Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    const original = new Map(saved)
    const job = await complete(engine)
    for (const [name, body] of original) expect(saved.get(name)).toEqual(body)
    expect(job.log.join("\n")).toContain("Could not read the metadata of 1 older backup: metadata.json is not valid JSON. Older backups were left in place.")
  })

  it("places an expired untagged backup by its ownership marker", async () => {
    const { engine, saved, seed, folder } = setup()
    const ours = "backup-2026-08-01-020000/", theirs = "backup-2026-08-02-020000/", damagedMarker = "backup-2026-08-03-020000/"
    for (const prefix of [ours, theirs]) seed(`${prefix}metadata.json`, { Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    folder(ours)
    folder(theirs, { ...owner, TenantId: OTHER })
    folder(damagedMarker, { ...owner, TenantId: OTHER })
    const kept = [...saved.entries()].filter(([name]) => name.startsWith(theirs) || name.startsWith(damagedMarker))
    await complete(engine)
    expect([...saved.keys()].some((name) => name.startsWith(ours))).toBe(false)
    for (const [name, body] of kept) expect(saved.get(name)).toEqual(body)
  })

  it("counts a manifestless folder's marker as another tenant in the container (review repro)", async () => {
    const { engine, saved, seed, folder } = setup()
    const abandoned = "backup-2026-08-01-020000/", legacy = "backup-2026-08-02-020000/"
    // Tenant B's run stopped before its manifest; tenant B's legacy backup records no tenant and has no marker.
    folder(abandoned, { ...owner, TenantId: OTHER })
    folder(legacy, null)
    seed(`${legacy}metadata.json`, { Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    const original = new Map(saved)
    await complete(engine)
    for (const [name, body] of original) expect(saved.get(name)).toEqual(body)
  })

  it("keeps untagged backups when a manifestless folder's marker cannot be read", async () => {
    const { engine, saved, seed, folder } = setup()
    const abandoned = "backup-2026-08-01-020000/", legacy = "backup-2026-08-02-020000/"
    folder(abandoned, "{ damaged")
    folder(legacy, null)
    seed(`${legacy}metadata.json`, { Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    const original = new Map(saved)
    await complete(engine)
    for (const [name, body] of original) expect(saved.get(name)).toEqual(body)
  })

  it("still ages out an untagged backup when nothing in the container shows another tenant", async () => {
    const { engine, saved, seed, folder } = setup()
    const abandoned = "backup-2026-08-01-020000/", legacy = "backup-2026-08-02-020000/"
    folder(abandoned)
    folder(legacy, null)
    seed(`${legacy}metadata.json`, { Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    await complete(engine)
    expect([...saved.keys()].some((name) => name.startsWith(legacy))).toBe(false)
    expect(saved.has(`${abandoned}${BACKUP_OWNER_FILE}`)).toBe(true)
  })

  it("keeps an untagged backup whose marker is oversized and reviews other candidates", async () => {
    const big = endlessBody(40, new TextEncoder().encode('{"TenantId":"'))
    const oversized = "backup-2026-08-01-020000/", ours = "backup-2026-08-02-020000/"
    const { engine, saved, seed, folder } = setup({ override: (url, sent) => sent.method === "GET" && url.pathname.endsWith(`${oversized}${BACKUP_OWNER_FILE}`) ? new Response(big.body) : undefined })
    seed(`${oversized}metadata.json`, { Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    folder(oversized)
    seed(`${ours}metadata.json`, { TenantId: TENANT, Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    folder(ours)
    const job = await complete(engine)
    expect(saved.has(`${oversized}metadata.json`)).toBe(true)
    expect([...saved.keys()].some((name) => name.startsWith(ours))).toBe(false)
    expect(job.log.join("\n")).toContain("is larger than the 32 MiB TenuVault reads")
    expect(big.pulled()).toBeLessThan(40)
  })

  it.each(["community", null] as const)("keeps saved monthly and yearly tier copies when Pro ends and the plan becomes %s", async (downgraded) => {
    let plan: Plan | null = "pro"
    const prefs = { retentionDays: 90, retentionMonths: 1, retentionYears: 2 }
    const { engine, saved, seed, folder } = setup({
      retention: () => effectiveRetentionDays(prefs.retentionDays, plan),
      tiers: savedRetentionPolicy(prefs),
      serverTime: () => new Date(),
    })
    const monthly = "backup-2026-06-28-020000/"
    const yearly = "backup-2025-12-31-020000/"
    const pending = "backup-2026-08-31-020000/"
    const dailyOnly = "backup-2026-08-29-020000/"
    for (const prefix of [monthly, yearly, pending, dailyOnly]) {
      folder(prefix)
      seed(`${prefix}metadata.json`, completeManifest)
    }
    await complete(engine)
    expect(saved.has(`${dailyOnly}metadata.json`)).toBe(true)

    plan = downgraded
    vi.setSystemTime(new Date("2026-10-13T12:00:00Z"))
    const job = await complete(engine)
    expect(job.log.join("\n")).toContain("Removed 1 backup older than 30 days.")
    for (const prefix of [monthly, yearly, pending]) {
      expect(saved.has(`${prefix}metadata.json`)).toBe(true)
      expect(saved.has(`${prefix}DeviceConfigurations/Old.json`)).toBe(true)
    }
    expect([...saved.keys()].some((name) => name.startsWith(dailyOnly))).toBe(false)
  })

  it("labels the same full and fallback copies in Timeline and leaves untagged backups out of shared-container tiers", async () => {
    const { fetch, seed, folder } = setup()
    const manifests = {
      "backup-2026-08-26-020000": { TenantId: OTHER },
      "backup-2026-08-25-020000": {},
      "backup-2026-08-24-020000": { TenantId: TENANT, MaskedSecretItems: [{ Folder: "DeviceConfigurations" }] },
      "backup-2026-08-23-020000": { TenantId: TENANT, AppOnlyExcludedTypes: ["ScopeTags"] },
      "backup-2026-08-22-020000": { TenantId: TENANT, Scope: { Excluded: ["AssignmentFilters"] } },
      "backup-2026-08-18-020000": { TenantId: TENANT },
      "backup-2026-07-22-020000": { TenantId: TENANT, Scope: { Excluded: ["AssignmentFilters"] } },
    }
    for (const [name, manifest] of Object.entries(manifests)) {
      folder(`${name}/`, null)
      seed(`${name}/metadata.json`, { Status: "Success", ...manifest })
    }
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).hostname === "login.microsoftonline.com") return Promise.resolve(Response.json({ access_token: "token" }))
      return fetch(input, init)
    })
    const response = await listBackups(new NextRequest("http://tenuvault.internal/api/list-backups", {
      method: "POST",
      body: JSON.stringify({ tenantId: TENANT, appId: "app", clientSecret: "placeholder", subscriptionId: "sub", resourceGroupName: "rg", storageAccountName: "contoso" }),
    }))
    expect(response.ok).toBe(true)
    const { backups } = await response.json() as { backups: BackupSummary[] }
    expect(backups.map(({ id, retentionQuality }) => [id, retentionQuality])).toEqual([
      ["backup-2026-08-25-020000", null],
      ["backup-2026-08-24-020000", "partial"],
      ["backup-2026-08-23-020000", "partial"],
      ["backup-2026-08-22-020000", "partial"],
      ["backup-2026-08-18-020000", "full"],
      ["backup-2026-07-22-020000", "partial"],
    ])
    const candidates = backups.map(({ id, retentionQuality }) => ({ id, time: retentionBackupTime(id)!, quality: retentionQuality ?? null }))
    expect([...selectRetentionTiers(candidates, now, 30, { retentionMonths: 2, retentionYears: 1 }).tiers]).toEqual([
      ["backup-2026-08-18-020000", "Monthly and yearly"],
      ["backup-2026-07-22-020000", "Monthly"],
    ])
  })

  it("keeps ownership when a protected policy interrupts normal retention", async () => {
    const { engine, saved, calls, seed, folder } = setup({ override: (url, sent) => {
      if (sent.method === "DELETE" && url.pathname.endsWith("/Old.json")) return new Response(null, { status: 409, headers: { "x-ms-error-code": "BlobImmutableDueToPolicy" } })
    } })
    const expired = "backup-2026-08-01-020000/"
    folder(expired)
    seed(`${expired}metadata.json`, { TenantId: TENANT, Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    const first = await complete(engine)
    expect(first.log.join("\n")).toContain("protected by the storage account's immutability policy or legal hold")
    expect(saved.has(`${expired}metadata.json`)).toBe(true)
    expect(saved.has(`${expired}${BACKUP_OWNER_FILE}`)).toBe(true)
    expect(calls.filter(call => call.request.method === "DELETE").map(call => call.name)).toEqual([`${expired}DeviceConfigurations/Old.json`])
    await vi.advanceTimersByTimeAsync(1000)
    await complete(engine)
    expect(saved.has(`${expired}${BACKUP_OWNER_FILE}`)).toBe(true)
    expect(saved.has(`${expired}DeviceConfigurations/Old.json`)).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE" && call.name.endsWith(BACKUP_OWNER_FILE))).toBe(false)
  })

  it("keeps the manifest after a conditional payload refusal and continues cleanup", async () => {
    const changed = "backup-2026-08-03-020000/", next = "backup-2026-08-02-020000/", deferred = "backup-2026-08-01-020000/"
    const { engine, saved, seed, folder } = setup({ limits: { candidates: 2, requests: 200, bytes: 100_000 }, override: (url, sent) => {
      if (sent.method === "DELETE" && url.pathname.endsWith(`${changed}DeviceConfigurations/New.json`)) {
        return new Response(null, { status: 412 })
      }
    } })
    const anotherPolicy = { id: "new" }
    for (const prefix of [changed, next, deferred]) {
      folder(prefix)
      seed(`${prefix}metadata.json`, completeManifest)
    }
    seed(`${changed}DeviceConfigurations/New.json`, anotherPolicy)
    seed(`${changed}metadata.json`, { ...completeManifest, Items: { ...items, "DeviceConfigurations/new": { file: "New.json", sha256: sha256(anotherPolicy) } } })
    const first = await complete(engine)
    expect(first.log.join("\n")).toContain("Retention partly removed")
    expect(first.log.join("\n")).toContain("changed during retention")
    expect(saved.has(`${changed}metadata.json`)).toBe(true)
    expect(saved.has(`${changed}${BACKUP_OWNER_FILE}`)).toBe(true)
    expect(saved.has(`${changed}DeviceConfigurations/Old.json`)).toBe(false)
    expect(saved.has(`${next}metadata.json`)).toBe(false)
    expect(saved.has(`${deferred}metadata.json`)).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    await complete(engine)
    expect(saved.has(`${deferred}metadata.json`)).toBe(false)
  })

  it("deletes ownership last after a complete retention deletion", async () => {
    const { engine, calls, seed, folder } = setup()
    const expired = "backup-2026-08-01-020000/"
    folder(expired)
    seed(`${expired}metadata.json`, { TenantId: TENANT, Status: "Success", Items: items, Scope: { Excluded: request.scope.excluded } })
    await complete(engine)
    expect(calls.filter(call => call.request.method === "DELETE").map(call => call.name)).toEqual([`${expired}DeviceConfigurations/Old.json`, `${expired}metadata.json`, `${expired}${BACKUP_OWNER_FILE}`])
  })

  it("leaves manifestless folders untouched when retention is disabled", async () => {
    const { engine, saved, calls, folder } = setup({ retention: 0 })
    folder(old)
    await complete(engine)
    expect(saved.has(`${old}${BACKUP_OWNER_FILE}`)).toBe(true)
    expect(calls.some(call => call.request.method === "HEAD" || call.request.method === "DELETE")).toBe(false)
  })

  it("excludes ownership from downloaded archives and keeps the existing import format", async () => {
    const { engine, fetch } = setup({ count: 1, retention: 0 })
    const job = await complete(engine)
    vi.useRealTimers()
    registerStorageToken("token", TENANT)
    const routeFetch: typeof fetch = (input, init) => new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url).hostname === "login.microsoftonline.com"
      ? Promise.resolve(Response.json({ access_token: "token" })) : fetch(input, init)
    vi.stubGlobal("fetch", routeFetch)
    vi.spyOn(console, "log").mockImplementation(() => undefined)
    const response = await downloadBackup(new NextRequest("http://localhost/api/download-backup", { method: "POST", body: JSON.stringify({ ...request, appId: "app", clientSecret: "fixture", backupId: job.backupFolder }) }))
    expect(response.status).toBe(200)
    const raw = Buffer.from(await response.arrayBuffer())
    const zip = await JSZip.loadAsync(raw)
    expect(zip.file(BACKUP_OWNER_FILE)).toBeNull()
    expect(zip.file("metadata.json")).not.toBeNull()
    expect(zip.file("DeviceConfigurations/Policy 0.json")).not.toBeNull()
    expect(await reviewArchive(raw)).toMatchObject({ tenantId: TENANT, backupId: job.backupFolder, count: 1 })
  })
})

describe("verified retention coverage", () => {
  it.each(["identity", "legacy snapshot hash", "byte hash"])("rejects a sealed policy that disagrees with its manifest %s", async mismatch => {
    const { engine, saved, calls, seed, folder } = setup()
    const older = "backup-2026-08-01-020000/"
    const newer = "backup-2026-09-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    const actual = mismatch === "identity" ? { id: "other" } : { id: "old", description: "actual" }
    seed(`${newer}DeviceConfigurations/Old.json`, actual, true)
    seed(`${newer}metadata.json`, { ...completeManifest, Items: { "DeviceConfigurations/old": {
      file: "Old.json",
      hash: snapshotHash(mismatch === "legacy snapshot hash" ? oldPolicy : actual),
      ...(mismatch === "byte hash" ? { sha256: sha256(oldPolicy) } : {}),
    } } }, true)
    // Current covers only CompliancePolicies, so older depends on newer for DeviceConfigurations.
    const job = await complete(engine, { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) })
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
    expect(job.log.join("\n")).toContain("does not match its manifest")
  })

  it.each(["missing", "damaged", "unauthenticated", "hash mismatch", "valid"])("checks every referenced policy before replacing the older copy: %s", async condition => {
    const { engine, saved, calls, seed, folder } = setup()
    const older = "backup-2026-08-01-020000/"
    const newer = "backup-2026-09-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    seed(`${newer}metadata.json`, {
      ...completeManifest,
      Items: condition === "unauthenticated" ? { "DeviceConfigurations/old": { file: "Old.json" } } : items,
    })
    if (condition !== "missing") {
      const body = condition === "damaged" ? "{ malformed" : condition === "hash mismatch" ? { id: "old", changed: true } : oldPolicy
      seed(`${newer}DeviceConfigurations/Old.json`, body)
    }
    // A failed read supplies no coverage. Independent current coverage still permits cleanup.
    const scope = condition === "damaged" ? request.scope : { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) }
    const job = await complete(engine, scope)
    expect(saved.has(`${older}metadata.json`)).toBe(!["valid", "damaged"].includes(condition))
    expect(saved.has(`${newer}metadata.json`)).toBe(true)
    const deletes = calls.filter(call => call.request.method === "DELETE")
    if (["valid", "damaged"].includes(condition)) expect(deletes.map(call => call.name)).toEqual([`${older}DeviceConfigurations/Old.json`, `${older}metadata.json`, `${older}${BACKUP_OWNER_FILE}`])
    else {
      expect(deletes).toEqual([])
      expect(job.log.join("\n")).toContain("could not be verified")
    }
  })

  it("revalidates a marked future-dated backup and applies normal retention once its date is no longer in the future", async () => {
    let serverTime = now
    const { engine, createEngine, saved, calls, seed, folder } = setup({ serverTime: () => serverTime })
    const older = "backup-2026-08-01-020000/"
    const redundant = "backup-2026-08-02-020000/"
    const future = "backup-2026-10-13-120000"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    seed(`${redundant}metadata.json`, { TenantId: TENANT, Status: "Success", Scope: { Included: ["CompliancePolicies"] }, Items: {} })
    folder(`${future}/`)
    seed(`${future}/metadata.json`, completeManifest)
    const withoutConfigurations = { excluded: INTUNE_TYPES.filter(type => type.folder !== "CompliancePolicies").map(type => type.folder) }
    const guardedJob = await complete(engine, withoutConfigurations)
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(saved.has(`${redundant}metadata.json`), guardedJob.log.join("\n")).toBe(false)
    expect(saved.has(`${future}/metadata.json`)).toBe(true)
    expect(saved.has(untrustedTimeMarker(future))).toBe(true)

    // Still in the future by 30 minutes: keep the marker and keep future out of retention coverage.
    serverTime = new Date("2026-10-13T11:30:00Z")
    vi.setSystemTime(serverTime)
    await complete(createEngine(), withoutConfigurations)
    expect(saved.has(untrustedTimeMarker(future))).toBe(true)
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(saved.has(`${future}/metadata.json`)).toBe(true)
    expect(calls.filter(call => call.request.method === "PUT" && call.name === untrustedTimeMarker(future))).toHaveLength(1)

    // No longer in the future, still inside 30-day retention: remove the marker and allow normal coverage.
    serverTime = new Date("2026-10-14T12:00:00Z")
    vi.setSystemTime(serverTime)
    await complete(createEngine(), withoutConfigurations)
    expect(saved.has(untrustedTimeMarker(future))).toBe(false)
    expect(saved.has(`${older}metadata.json`)).toBe(false)
    expect(saved.has(`${future}/metadata.json`)).toBe(true)

    // Past 30-day retention: normal retention verifies and deletes it.
    serverTime = new Date("2026-12-12T12:00:00Z")
    vi.setSystemTime(serverTime)
    await complete(createEngine())
    expect(saved.has(`${future}/metadata.json`)).toBe(false)
  })

  it("still verifies every file before removing a previously marked backup once its date is past", async () => {
    let serverTime = new Date("2026-12-12T12:00:00Z")
    const { engine, saved, seed, folder } = setup({ serverTime: () => serverTime })
    vi.setSystemTime(serverTime)
    const formerlyFuture = "backup-2026-10-13-120000"
    folder(`${formerlyFuture}/`)
    seed(`${formerlyFuture}/metadata.json`, completeManifest)
    seed(`${formerlyFuture}/DeviceConfigurations/Old.json`, { id: "old", changed: true })
    seed(untrustedTimeMarker(formerlyFuture), { BackupFolder: formerlyFuture, RunId: "earlier" })

    const job = await complete(engine)
    expect(saved.has(untrustedTimeMarker(formerlyFuture))).toBe(false)
    expect(saved.has(`${formerlyFuture}/metadata.json`)).toBe(true)
    expect(job.log.join("\n")).toContain("could not be verified")
  })

  it("skips retention with a warning when Graph and Azure Storage times disagree by more than five minutes", async () => {
    let graphNow = new Date("2026-10-12T12:00:00Z")
    let storageNow = new Date("2026-10-12T12:06:00Z")
    const { engine, createEngine, saved, calls, seed, folder } = setup({
      graphTime: () => graphNow,
      serverTime: () => storageNow,
    })
    const older = "backup-2026-08-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)

    const disagreed = await complete(engine)
    expect(disagreed.log.join("\n")).toContain("Microsoft Graph and Azure Storage reported different times")
    expect(disagreed.results?.warnings).toBe(1)
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)

    // Within five minutes: retention proceeds normally.
    storageNow = new Date("2026-10-12T12:04:00Z")
    vi.setSystemTime(new Date("2026-10-12T12:01:00Z"))
    const agreed = await complete(createEngine())
    expect(saved.has(`${older}metadata.json`), agreed.log.join("\n")).toBe(false)
  })

  it("completes an Azure backup across a redirected Blob response without using it as a time source", async () => {
    let redirectedOnce = false
    let savedMap!: Map<string, Buffer>
    const { engine, saved, seed, folder } = setup({
      count: 1,
      override: (url, sent) => {
        if (url.hostname !== "contoso.blob.core.windows.net" || sent.method !== "PUT" || url.search || !url.pathname.endsWith("/metadata.json")) return undefined
        expect(sent.redirect).not.toBe("error")
        redirectedOnce = true
        return (async () => {
          const name = decodeURIComponent(url.pathname.slice("/intune-backups/".length))
          savedMap.set(name, Buffer.from(await sent.arrayBuffer()))
          const response = withServerDate(new Response(null, { status: 201 }), new Date("2030-01-01T00:00:00Z"))
          Object.defineProperty(response, "redirected", { value: true })
          Object.defineProperty(response, "url", { value: url.href })
          return response
        })()
      },
    })
    savedMap = saved
    const older = "backup-2026-08-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)

    const job = await complete(engine)
    expect(redirectedOnce).toBe(true)
    expect(job.status).toBe("Completed")
    expect(saved.has(`${older}metadata.json`), job.log.join("\n")).toBe(false)
  })

  it("uses the Azure response Date on the first run, even when the device clock is ahead", async () => {
    const { engine, saved, calls, seed, folder } = setup()
    const recent = "backup-2026-10-08-020000/"
    folder(recent)
    seed(`${recent}metadata.json`, completeManifest)
    vi.setSystemTime(new Date("2026-11-16T12:00:00Z"))
    const job = await complete(engine)
    expect(job.log.join("\n")).toContain("differs from Microsoft's time by about 840.0 hours")
    expect(saved.has(`${recent}metadata.json`)).toBe(true)
    expect(saved.has(untrustedTimeMarker(job.backupFolder!))).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
  })

  it("uses Azure server time to calculate age when the device clock is within one hour", async () => {
    const { engine, saved, seed, folder } = setup()
    const recent = "backup-2026-09-12-123000/"
    folder(recent)
    seed(`${recent}metadata.json`, completeManifest)
    const expired = "backup-2026-09-12-115900/"
    folder(expired)
    seed(`${expired}metadata.json`, completeManifest)
    vi.setSystemTime(new Date("2026-10-12T12:55:00Z"))
    const job = await complete(engine)
    expect(saved.has(`${recent}metadata.json`)).toBe(true)
    expect(saved.has(`${expired}metadata.json`), job.log.join("\n")).toBe(false)
  })

  it("keeps expired Azure backups when Azure returns no Date header", async () => {
    const { engine, saved, calls, seed, folder } = setup({ graphTime: () => now, serverTime: () => null })
    const older = "backup-2026-08-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    const job = await complete(engine)
    expect(job.log.join("\n")).toContain("could not verify the time with Microsoft")
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
  })

  it.each(["requests", "bytes"] as const)("keeps the expired backup when the %s budget is exhausted", async limit => {
    const limits = { candidates: 4, requests: 100, bytes: 100_000, [limit]: limit === "requests" ? 5 : 200 }
    const { engine, saved, calls, seed, folder } = setup({ limits })
    const older = "backup-2026-08-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    const job = await complete(engine)
    const reads = calls.filter(call => ["GET", "DELETE"].includes(call.request.method) && new URL(call.request.url).hostname !== "graph.microsoft.com")
    expect(reads.filter(call => call.name.startsWith(older)).length).toBeLessThanOrEqual(limits.requests)
    expect(job.log.join("\n")).toContain("reached its storage budget")
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
  })

  it("escalates when a verified candidate repeatedly exceeds its delete request budget", async () => {
    const { engine, saved, calls, seed, folder } = setup({ limits: { candidates: 4, requests: 8, bytes: 100_000 } })
    const older = "backup-2026-08-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    for (let run = 1; run <= 3; run++) {
      const job = await complete(engine)
      expect(job.log.join("\n")).toContain("reached its storage budget")
      expect(job.log.join("\n").includes("Retention has repeatedly kept")).toBe(run === 3)
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(calls.some(call => call.request.method === "DELETE")).toBe(false)
  })

  it("keeps an oversized candidate and resumes with smaller older backups", async () => {
    const { engine, saved, seed, folder } = setup({ limits: { candidates: 8, requests: 100, bytes: 32_000 } })
    const older = "backup-2026-08-01-020000/", oversized = "backup-2026-09-01-020000/"
    folder(older)
    seed(`${older}metadata.json`, completeManifest)
    const bigPolicy = { ...oldPolicy, settings: "a".repeat(64_000) }
    seed(`${oversized}DeviceConfigurations/Old.json`, bigPolicy)
    seed(`${oversized}metadata.json`, { ...completeManifest, Items: { "DeviceConfigurations/old": { file: "Old.json", sha256: sha256(bigPolicy) } } })
    const first = await complete(engine)
    expect(first.log.join("\n")).toContain(`Kept backup ${oversized} because retention reached its storage budget`)
    expect(saved.has(`${older}metadata.json`)).toBe(false)
    for (let run = 2; run <= 3; run++) {
      await vi.advanceTimersByTimeAsync(1000)
      const job = await complete(engine)
      expect(job.log.join("\n").includes("Retention has repeatedly kept")).toBe(run === 3)
    }
    expect(saved.has(`${oversized}metadata.json`)).toBe(true)
  })

  it("gives a candidate its own byte budget after verifying the latest backup", async () => {
    const { engine, saved, seed } = setup({ count: 1, limits: { candidates: 8, requests: 100, bytes: 13_000 },
      override: url => url.hostname === "graph.microsoft.com" && url.pathname.endsWith("/deviceConfigurations/p0")
        ? Response.json({ id: "p0", displayName: "Policy 0", description: "a".repeat(8_000), assignments: [] }) : undefined })
    const older = "backup-2026-08-01-020000/"
    const old = { id: "old", description: "b".repeat(8_000) }
    seed(`${older}DeviceConfigurations/Old.json`, old)
    seed(`${older}metadata.json`, { ...completeManifest, Items: { "DeviceConfigurations/old": { file: "Old.json", hash: snapshotHash(old) } } })
    const job = await complete(engine)
    expect(saved.get(`${job.backupFolder}/DeviceConfigurations/Policy 0.json`)!.length).toBeGreaterThan(8_000)
    expect(saved.has(`${older}metadata.json`)).toBe(false)
    expect(job.log.join("\n")).toContain("Removed 1 backup")
  })

  it.each([false, true])("resumes a byte-limited verification after restart and rechecks changed ETags (%s)", async changed => {
    const values = new Map<string, string>()
    const progress = { get: (key: string) => values.get(key) ?? null, set: (key: string, value: string) => { values.set(key, value) },
      delete: (key: string) => { values.delete(key) } }
    const { engine, createEngine, saved, calls, seed, folder } = setup({ progress, limits: { candidates: 8, requests: 100, bytes: 13_000 } })
    const older = "backup-2026-08-01-020000/"
    folder(older)
    const first = { id: "first", description: "a".repeat(8_000) }
    const second = { id: "second", description: "b".repeat(8_000) }
    const firstPath = `${older}DeviceConfigurations/First.json`
    const secondPath = `${older}DeviceConfigurations/Second.json`
    saved.delete(`${older}DeviceConfigurations/Old.json`)
    seed(firstPath, first)
    seed(secondPath, second)
    seed(`${older}metadata.json`, { ...completeManifest, Items: {
      "DeviceConfigurations/first": { file: "First.json", hash: snapshotHash(first) },
      "DeviceConfigurations/second": { file: "Second.json", hash: snapshotHash(second) },
    } })
    expect((await complete(engine)).log.join("\n")).toContain("reached its storage budget")
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    if (changed) seed(firstPath, { ...first, description: "changed" })
    calls.length = 0
    await vi.advanceTimersByTimeAsync(1000)
    const resumed = await complete(createEngine())
    expect(saved.has(`${older}metadata.json`)).toBe(changed)
    expect(calls.some(call => call.name === firstPath && call.request.method === "GET")).toBe(changed)
    if (changed) expect(resumed.log.join("\n")).toContain("does not match its manifest")
  })

  it.each(["unchanged", "recovery keyring", "manifest entry", "ETag"])("resumes sealed verification only with the same evidence (%s)", async changed => {
    const progress = memoryStore()
    const { engine, createEngine, saved, calls, seed, keys } = setup({ progress, limits: { candidates: 8, requests: 100, bytes: 13_000 } })
    const older = "backup-2026-08-01-020000/"
    const manifestPath = `${older}metadata.json`
    const firstPath = `${older}DeviceConfigurations/First.json`
    const secondPath = `${older}DeviceConfigurations/Second.json`
    const first = { id: "first", description: "a".repeat(8000) }
    const second = { id: "second", description: "b".repeat(8000) }
    const entries = {
      "DeviceConfigurations/first": { file: "First.json", sha256: sha256(first) },
      "DeviceConfigurations/second": { file: "Second.json", sha256: sha256(second) },
    }
    const writeManifest = () => seed(manifestPath, { ...completeManifest, Items: entries }, true)
    writeManifest()
    seed(firstPath, first, true)
    seed(secondPath, second, true)
    expect((await complete(engine)).log.join("\n")).toContain("reached its storage budget")
    expect(saved.has(manifestPath)).toBe(true)
    expect([...progress.values.values()].join("")).toContain("DeviceConfigurations/First.json")

    if (changed === "recovery keyring") keys[0] = Buffer.alloc(32, 5)
    if (changed === "manifest entry") {
      entries["DeviceConfigurations/first"].sha256 = "wrong"
      writeManifest()
    }
    if (changed === "ETag") seed(firstPath, first, true)
    // Keep the manifest readable with the new key but leave the cached payload sealed with the old one.
    if (changed === "recovery keyring") seed(manifestPath, { ...completeManifest, Items: entries }, true, keys[0])
    calls.length = 0
    await vi.advanceTimersByTimeAsync(1000)
    const job = await complete(createEngine())
    expect(calls.some(call => call.name === firstPath && call.request.method === "GET")).toBe(changed !== "unchanged")
    expect(saved.has(manifestPath)).toBe(changed !== "unchanged")
    if (changed === "recovery keyring") expect(job.log.join("\n")).toContain(LEGACY_SEALED_MESSAGE)
    if (changed === "manifest entry") expect(job.log.join("\n")).toContain("does not match its manifest")
    if (changed === "ETag") expect(job.log.join("\n")).toContain("reached its storage budget")
  })

  it("resumes sealed sharded reads and invalidates the completed receipt when the keyring changes", async () => {
    const prefix = "backup-large-2026-08-01-020000/"
    const folder = "DeviceConfigurations"
    const first = { id: "a", description: "a".repeat(8000) }
    const second = { id: "b", description: "b".repeat(8000) }
    const shardName = indexPath(folder, 0)
    const shard = [first, second].map(item => ({ id: item.id, file: `${item.id}.json`, hash: snapshotHash(item) }))
    const manifest = {
      LargeItems: { [folder]: { version: 1, count: 2, shards: 1, complete: true } },
      LargeIndexHashes: { [shardName]: sha256(shard) },
    }
    const stored = new Map<string, { bytes: Buffer; etag: string }>()
    const etags = new Map<string, string>()
    for (const [name, value] of [["metadata.json", manifest], [shardName, shard], [`${folder}/a.json`, first], [`${folder}/b.json`, second]] as const) {
      const logical = prefix + name
      const path = "/" + backupStoragePath(logical)
      const bytes = sealLegacyAzure(Buffer.from(JSON.stringify(value)), master, TENANT, new URL(path, base))
      const etag = `"${name}"`
      stored.set(path, { bytes, etag })
      etags.set(logical, etag)
    }
    const calls: string[] = []
    const keys = [master]
    const fetch = legacyAzureReader(async input => {
      const path = new URL(String(input)).pathname
      calls.push(path)
      const { bytes, etag } = stored.get(path)!
      return new Response(new Uint8Array(bytes), { headers: { etag } })
    }, () => keys)
    registerStorageToken("token", TENANT)
    const storage = new BlobWriter(fetch, "contoso", async () => "token")
    const listing = { blobs: [...etags.keys()], prefixes: [], sizes: new Map(), etags }
    const progress = { files: {}, attempts: 0 }
    const verify = () => verifyHalf(storage.withBudget(new RetentionBudget({ candidates: 1, requests: 100, bytes: 13_000 })),
      prefix, manifest, listing, undefined, progress, legacyRecoveryFingerprint(keys))
    await expect(verify()).rejects.toBeInstanceOf(RetentionBudgetError)
    expect(progress.files).toHaveProperty([`large:${folder}/a`])
    calls.length = 0
    await expect(verify()).resolves.toMatchObject({ counts: new Map([[folder, 2]]) })
    expect(calls.every(path => !path.endsWith("/a.json"))).toBe(true)
    calls.length = 0
    await verify()
    expect(calls).toEqual([])
    keys.push(Buffer.alloc(32, 5))
    await expect(verify()).rejects.toBeInstanceOf(RetentionBudgetError)
    expect(calls.some(path => path.endsWith("/a.json"))).toBe(true)
  })

  it("continues with the next candidate after reaching the candidate limit", async () => {
    const { engine, saved, calls, seed, folder } = setup({ limits: { candidates: 1, requests: 25, bytes: 100_000 } })
    const older = "backup-2026-08-01-020000/", newer = "backup-2026-09-01-020000/"
    for (const prefix of [older, newer]) {
      folder(prefix)
      seed(`${prefix}metadata.json`, completeManifest)
    }
    const first = await complete(engine)
    expect(first.log.join("\n")).toContain("will continue reviewing older backups")
    expect(saved.has(`${newer}metadata.json`)).toBe(false)
    expect(saved.has(`${older}metadata.json`)).toBe(true)
    expect(calls.some(call => call.name === `${older}metadata.json` && call.request.method === "GET")).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    await complete(engine)
    expect(saved.has(`${older}metadata.json`)).toBe(false)
    for (const call of calls.filter(call => call.request.method === "DELETE")) expect(call.request.headers.get("if-match")).toBe('"fixture"')
  })
})
