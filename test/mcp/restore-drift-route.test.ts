import { afterEach, describe, expect, it, vi } from "vitest"
import { executionMetadata } from "../../src/main/api/execution-metadata"
import { NextRequest } from "../../src/main/api/next-server-shim"
import { setMainAuditSink } from "../../src/main/api/audit-sink"
import { setAuditOutboxStore } from "../../src/portal/lib/audit/outbox"
import { POST, mcpLiveStateHashes, mcpVerifyCurrentFor } from "../../src/portal/app/api/restore-backup/route"
import { liveStateHash, LiveDriftedError, MCP_LIVE_ABSENT } from "../../src/shared/intune/live-state-hash"
import type { Item } from "../../src/shared/intune/registry"

const backupId = "backup-2026-09-25-120000"
const policyPath = `${backupId}/DeviceConfigurations/Example.json`
const snapshot: Item = {
  id: "original", displayName: "Example",
  "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [],
}
const liveObject: Item = { ...snapshot, displayName: "Changed live", assignments: [] }
const baseBody = {
  tenantId: "tenant", appId: "app", clientSecret: "placeholder", storageAccountName: "storage",
  backupId, restoreType: "selective", selectedPolicies: [{ path: policyPath }], mode: "replace", assignments: false,
}
const request = (data: object) => new NextRequest("http://tenuvault.internal/api/restore-backup", {
  method: "POST", body: JSON.stringify(data),
})

afterEach(() => { vi.unstubAllGlobals(); setMainAuditSink(undefined); setAuditOutboxStore() })

function stubRestoreFetch() {
  const graphWrites: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "test" })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      const name = url.pathname.split("/").slice(2).map(decodeURIComponent).join("/")
      if (name === `${backupId}/metadata.json`) return Response.json({ Status: "Success", TenantId: "tenant" })
      if (name === policyPath) return Response.json(snapshot)
      return new Response("", { status: 404 })
    }
    if (url.hostname === "graph.microsoft.com") {
      const method = init?.method ?? "GET"
      if (method === "GET") return Response.json({ ...liveObject })
      graphWrites.push(`${method} ${url.pathname}`)
      return Response.json({ id: "original" })
    }
    throw new Error(`Unexpected request ${url}`)
  }))
  return graphWrites
}

describe("MCP restore drift hashes at the restore route", () => {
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

  it("ignores liveStateHashes for non-MCP dispatches and restores as before", async () => {
    const graphWrites = stubRestoreFetch()
    const body = { ...baseBody, liveStateHashes: { [policyPath]: MCP_LIVE_ABSENT } }
    const response = await POST(request(body))
    const result = await response.json()
    expect(result.details.results[0].success).toBe(true)
    expect(graphWrites.length).toBeGreaterThan(0)
  })
})
