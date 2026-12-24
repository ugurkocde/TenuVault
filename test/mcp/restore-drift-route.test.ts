import { afterEach, describe, expect, it, vi } from "vitest"
import { executionMetadata } from "../../src/main/api/execution-metadata"
import { NextRequest } from "../../src/main/api/next-server-shim"
import { setMainAuditSink } from "../../src/main/api/audit-sink"
import { setAuditOutboxStore } from "../../src/portal/lib/audit/outbox"
import { POST, mcpLiveStateHashes, mcpVerifyCurrentFor } from "../../src/portal/app/api/restore-backup/route"
import { liveStateHash, LiveDriftedError, MCP_LIVE_ABSENT } from "../../src/shared/intune/live-state-hash"
import { typeForFolder, type Item } from "../../src/shared/intune/registry"
import { saveWrite, setRestoreJournalStore, writeKey } from "../../src/main/storage/restore-journal"
import { snapshotHash } from "../../src/portal/lib/policies/backup-manifest"
import { mcpActionToolsRoute } from "../../src/main/mcp/action-tools-route"
import { localStorageAccountName } from "../../src/shared/constants"
import { memoryStore } from "../helpers"

const backupId = "backup-2026-09-25-120000"
const policyPath = `${backupId}/DeviceConfigurations/Example.json`
const snapshot: Item = {
  id: "original", displayName: "Example",
  "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [],
}
const liveObject: Item = { ...snapshot, displayName: "Changed live", assignments: [] }
const token = `header.${Buffer.from(JSON.stringify({ scp: "DeviceManagementConfiguration.ReadWrite.All" })).toString("base64url")}.sig`
const manifest = { Status: "Success", TenantId: "tenant", Items: { "DeviceConfigurations/original": { file: "Example.json", hash: snapshotHash(snapshot) } } }
const baseBody = {
  tenantId: "tenant", appId: "app", clientSecret: "placeholder", storageAccountName: "storage",
  backupId, restoreType: "selective", selectedPolicies: [{ path: policyPath, id: snapshot.id, hash: snapshotHash(snapshot) }], mode: "replace", assignments: false,
}
const request = (data: object) => new NextRequest("http://tenuvault.internal/api/restore-backup", {
  method: "POST", body: JSON.stringify(data),
})

const recreatedObject: Item = { ...snapshot, id: "recreated-id", assignments: [] }

afterEach(() => { vi.unstubAllGlobals(); setMainAuditSink(undefined); setAuditOutboxStore(); setRestoreJournalStore(memoryStore()) })

function seedRecreatedJournal(tenant = "tenant") {
  setRestoreJournalStore(memoryStore())
  const type = typeForFolder("DeviceConfigurations")!
  saveWrite({
    key: writeKey(tenant, "POST", type.path, { displayName: "Example" }), tenant, method: "POST", path: type.path,
    at: new Date().toISOString(), state: "complete", objectId: "recreated-id", label: "Example", sourceId: "original",
  })
}

function stubRecreatedRestoreFetch() {
  const graphWrites: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: token })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      const name = url.pathname.split("/").slice(2).map(decodeURIComponent).join("/")
      if (name === `${backupId}/metadata.json`) return Response.json(manifest)
      if (name === policyPath) return Response.json(snapshot)
      return new Response("", { status: 404 })
    }
    if (url.hostname === "graph.microsoft.com") {
      const method = init?.method ?? "GET"
      if (method === "GET") {
        if (url.pathname.includes("/assignments")) return Response.json({ value: [] })
        if (decodeURIComponent(url.pathname).includes("recreated-id")) return Response.json({ ...recreatedObject })
        return Response.json({ error: { code: "ResourceNotFound", message: "Not found" } }, { status: 404 })
      }
      graphWrites.push(`${method} ${url.pathname}`)
      return Response.json({ id: "recreated-id" })
    }
    throw new Error(`Unexpected request ${url}`)
  }))
  return graphWrites
}

function stubRestoreFetch(deleted = false) {
  const graphWrites: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: token })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      const name = url.pathname.split("/").slice(2).map(decodeURIComponent).join("/")
      if (name === `${backupId}/metadata.json`) return Response.json(manifest)
      if (name === policyPath) return Response.json(snapshot)
      return new Response("", { status: 404 })
    }
    if (url.hostname === "graph.microsoft.com") {
      const method = init?.method ?? "GET"
      if (method === "GET" && deleted) return Response.json({ error: { code: "ResourceNotFound" } }, { status: 404 })
      if (method === "GET") return Response.json({ ...liveObject })
      graphWrites.push(`${method} ${url.pathname}`)
      return Response.json({ id: "original" })
    }
    throw new Error(`Unexpected request ${url}`)
  }))
  return graphWrites
}

describe("MCP restore drift hashes at the restore route", () => {
  it("accepts Apple sync and ordering changes after preview but rejects configuration drift", async () => {
    const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    const folder = "AppleAutomatedEnrollment"
    const live = { id: "original", tokenName: "Enrollment", syncedDeviceCount: 2, lastSuccessfulSyncDateTime: "2026-09-24T12:00:00Z" }
    const mac = { id: "mac", displayName: "Mac", "@odata.type": "#microsoft.graph.depMacOSEnrollmentProfile",
      enabledSkipKeys: ["Siri", "AppleID"], enrollmentTimeAzureAdGroupIds: [tenantId] }
    const ios = { id: "ios", displayName: "Tablet", "@odata.type": "#microsoft.graph.depIOSEnrollmentProfile" }
    const saved = { ...live, enrollmentProfiles: [{ ...mac, displayName: "Saved" }, ios] }
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.hostname === "login.microsoftonline.com") {
        const claims = { scp: "DeviceManagementServiceConfig.ReadWrite.All" }
        return Response.json({ access_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig` })
      }
      if (url.pathname.endsWith("/metadata.json")) return Response.json({ TenantId: tenantId, Status: "Success",
        Items: { [`${folder}/original`]: { file: "Example.json", hash: snapshotHash(saved) } } })
      if (url.pathname.endsWith("/Example.json")) return Response.json(saved)
      if (url.pathname.endsWith("/enrollmentProfiles")) return Response.json({ value: [mac, ios] })
      if (url.pathname.endsWith("/original")) return Response.json(live)
      return new Response(null, { status: 404 })
    })
    const response = await executionMetadata.run({ trigger: "mcp" }, () => mcpActionToolsRoute.POST!(request({
      ...baseBody, tenantId, storageAccountName: localStorageAccountName(tenantId), mcpOp: "preview", items: [{ folder, itemId: live.id }],
    })))
    const item = (await response.json()).items[0]
    expect(item.predicted).toBe("update_in_place")
    const verify = mcpVerifyCurrentFor(item.liveHash)
    const synced = { ...live, syncedDeviceCount: 3, lastSuccessfulSyncDateTime: "2026-09-25T12:00:00Z", lastSyncErrorCode: 0,
      enrollmentProfiles: [ios, { ...mac, enabledSkipKeys: ["AppleID", "Siri", "Siri"], adminAccountPassword: null }] }
    expect(() => verify(synced)).not.toThrow()
    for (const change of [{ isDefault: true }, { enabledSkipKeys: ["Siri"] }, { enrollmentTimeAzureAdGroupIds: [] }]) {
      expect(() => verify({ ...synced, enrollmentProfiles: [ios, { ...mac, ...change }] })).toThrow(LiveDriftedError)
    }
    expect(() => verify({ ...synced, tokenName: "Changed" })).toThrow(LiveDriftedError)
  })

  it("accepts hex hashes and the absent sentinel only for MCP dispatches", async () => {
    const hexHash = liveStateHash(liveObject)
    const body = { liveStateHashes: { [policyPath]: MCP_LIVE_ABSENT, other: hexHash, bad: "nope" } }
    expect(mcpLiveStateHashes(body)).toBeUndefined()
    const parsed = await executionMetadata.run({ trigger: "mcp" }, async () => mcpLiveStateHashes(body))
    expect(parsed).toEqual({ [policyPath]: "absent", other: hexHash })
  })

  it("throws LiveDriftedError for the absent sentinel when a live object exists", () => {
    expect(() => mcpVerifyCurrentFor(MCP_LIVE_ABSENT)(liveObject)).toThrow(LiveDriftedError)
    expect(() => mcpVerifyCurrentFor(liveStateHash(liveObject))(liveObject)).not.toThrow()
    expect(() => mcpVerifyCurrentFor(liveStateHash(snapshot))(liveObject)).toThrow(LiveDriftedError)
  })

  it("skips a replace as drifted with no Graph write when an absent-previewed object now exists", async () => {
    const graphWrites = stubRestoreFetch()
    const body = { ...baseBody, liveStateHashes: { [policyPath]: MCP_LIVE_ABSENT } }
    const response = await executionMetadata.run({ trigger: "mcp", correlationId: "mcp-action-1" }, () => POST(request(body)))
    const result = await response.json()
    expect(result.details.results[0].error).toContain("skipped_drifted")
    expect(graphWrites).toEqual([])
  })

  it("skips a replace as drifted with no Graph write when an absent-previewed object was recreated under a new ID", async () => {
    seedRecreatedJournal()
    const graphWrites = stubRecreatedRestoreFetch()
    const body = { ...baseBody, liveStateHashes: { [policyPath]: MCP_LIVE_ABSENT } }
    const response = await executionMetadata.run({ trigger: "mcp", correlationId: "mcp-action-1" }, () => POST(request(body)))
    const result = await response.json()
    expect(result.details.results[0].error).toContain("skipped_drifted")
    expect(graphWrites).toEqual([])
  })

  it.each([
    { sameTenant: true, expectedLookup: true },
    { sameTenant: false, expectedLookup: false },
  ])("restricts preview lookup of recreated objects to the authenticated tenant (same tenant: $sameTenant)", async ({ sameTenant, expectedLookup }) => {
    const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    seedRecreatedJournal(sameTenant ? tenantId : "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")
    const graphReads: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const path = decodeURIComponent(url.pathname)
      if (url.hostname === "login.microsoftonline.com") {
        const scopeText = init?.body instanceof URLSearchParams ? init.body.get("scope") ?? "" : String(init?.body ?? "")
        if (scopeText.includes("storage.azure.com")) return Response.json({ access_token: "storage-fixture" })
        const claims = { scp: "DeviceManagementConfiguration.ReadWrite.All" }
        return Response.json({ access_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig` })
      }
      if (url.hostname === "graph.microsoft.com") {
        graphReads.push(path)
        if (path.includes("/assignments")) return Response.json({ value: [] })
        if (path.includes("recreated-id")) return Response.json({ ...recreatedObject })
        return Response.json({ error: { code: "ResourceNotFound", message: "Not found" } }, { status: 404 })
      }
      if (url.hostname.endsWith(".blob.core.windows.net")) {
        if (path.endsWith(`/${backupId}/metadata.json`)) {
          return Response.json({
            TenantId: tenantId, Status: "Success",
            Items: { "DeviceConfigurations/original": { file: "Example.json", hash: snapshotHash(snapshot) } },
          })
        }
        if (path.endsWith(`/${backupId}/DeviceConfigurations/Example.json`)) return Response.json({ ...snapshot })
        return new Response(null, { status: 404 })
      }
      return new Response(null, { status: 404 })
    }))
    const previewBody = {
      tenantId, appId: "app", clientSecret: "placeholder", storageAccountName: localStorageAccountName(tenantId),
      mcpOp: "preview", backupId, items: [{ folder: "DeviceConfigurations", itemId: "original" }], mode: "replace",
    }
    const response = await executionMetadata.run({ trigger: "mcp" }, () =>
      mcpActionToolsRoute.POST!(new NextRequest("http://tenuvault.internal/api/mcp/action-tools", {
        method: "POST", body: JSON.stringify(previewBody),
      })))
    const result = await response.json()
    expect(graphReads.some(path => path.includes("recreated-id"))).toBe(expectedLookup)
    if (!sameTenant) {
      expect(result.items[0].liveHash).toBe(MCP_LIVE_ABSENT)
      expect(result.items[0].predicted).toBe("recreate")
      return
    }
    expect(result.items[0].liveHash).toMatch(/^[a-f0-9]{64}$/)
    expect(result.items[0].liveHash).not.toBe(MCP_LIVE_ABSENT)
    expect(result.items[0].predicted).not.toBe("recreate")
  })

  it("does not recreate a policy deleted after the admin previewed an update", async () => {
    const writes = stubRestoreFetch(true)
    const body = { ...baseBody, liveStateHashes: { [policyPath]: liveStateHash(liveObject) } }
    const response = await executionMetadata.run({ trigger: "mcp" }, () => POST(request(body)))
    expect((await response.json()).details.results[0].error).toContain("skipped_drifted")
    expect(writes).toEqual([])
  })

  it("refuses a changed inventory and a missing live hash before any write", async () => {
    const writes = stubRestoreFetch()
    for (const body of [baseBody, { ...baseBody, mode: "copy", selectedPolicies: [{ path: policyPath, id: snapshot.id, hash: "different" }] }]) {
      const response = await executionMetadata.run({ trigger: "mcp" }, () => POST(request(body)))
      expect(response.status).toBe(409)
    }
    expect(writes).toEqual([])
  })

  it("ignores liveStateHashes for non-MCP dispatches and restores as before", async () => {
    const graphWrites = stubRestoreFetch()
    const body = { ...baseBody, liveStateHashes: { [policyPath]: MCP_LIVE_ABSENT } }
    const response = await POST(request(body))
    const result = await response.json()
    expect(result.details.results[0].success).toBe(true)
    expect(graphWrites.length).toBeGreaterThan(0)
  })
})
