import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { localStorageAccountName } from "../../src/shared/constants"
import { ApiHost } from "../../src/main/api/host"
import { McpActivity } from "../../src/main/mcp/activity"
import { liveFields } from "../../src/main/mcp/backup-diff"
import { mcpBackupRoute } from "../../src/main/mcp/read-backup-route"
import { mcpActionToolsRoute } from "../../src/main/mcp/action-tools-route"
import type { McpConfig } from "../../src/main/mcp/config"
import { PendingActionQueue } from "../../src/main/mcp/pending-actions"
import { McpRouteAdapter } from "../../src/main/mcp/route-adapter"
import { createMcpActionExecutor, registerMcpTools } from "../../src/main/mcp/tools"
import { setRestoreJournalStore } from "../../src/main/storage/restore-journal"
import { POST as validate } from "../../src/portal/app/api/restore-validate/route"
import { POST as preview } from "../../src/portal/app/api/restore-preview/route"
import { POST as restore } from "../../src/portal/app/api/restore-backup/route"
import { memoryStore } from "../helpers"
import { snapshotHash } from "../../src/portal/lib/policies/backup-manifest"
import { mcpMissingScopesForFolders } from "../../src/main/mcp/restore-guards"
import { grantedPermissions } from "../../src/shared/services/token"

const TENANT_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const CLIENT_ID = "cccccccc-cccc-cccc-cccc-cccccccccccc"
const BACKUP_ID = "backup-2026-10-02-120000"
const FOLDER_NAME = "DeviceConfigurations"
const ITEM_ID = "policy-1"
const SNAPSHOT = {
  id: ITEM_ID, displayName: "Example policy", description: "Saved description",
  "@odata.type": "#microsoft.graph.windows10CustomConfiguration",
  omaSettings: [], assignments: [],
}
const LIVE_OBJECT = { ...SNAPSHOT, displayName: "Example policy" }

type LiveMode = "present" | "absent" | "failed" | "no-token"
const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.unstubAllGlobals()
  setRestoreJournalStore(memoryStore())
})

async function previewWithLive(liveMode: LiveMode, name = LIVE_OBJECT.displayName, description = LIVE_OBJECT.description) {
  setRestoreJournalStore(memoryStore())
  const live = { ...LIVE_OBJECT, displayName: name, description }
  const writes: string[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const path = decodeURIComponent(url.pathname)
    if (url.hostname === "login.microsoftonline.com") {
      const scopeText = init?.body instanceof URLSearchParams ? init.body.get("scope") ?? "" : String(init?.body ?? "")
      if (scopeText.includes("storage.azure.com")) return Response.json({ access_token: "storage-fixture" })
      if (liveMode === "no-token") return Response.json({ error: "interaction_required" }, { status: 401 })
      const claims = { scp: "DeviceManagementConfiguration.ReadWrite.All" }
      return Response.json({ access_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig` })
    }
    if (url.hostname === "graph.microsoft.com") {
      if (liveMode === "absent") return Response.json({ error: { code: "ResourceNotFound", message: "Not found" } }, { status: 404 })
      if (liveMode === "failed") return Response.json({ error: { message: "Graph read failed" } }, { status: 403 })
      if (path.includes("/assignments")) return Response.json({ value: [] })
      if (init?.method && init.method !== "GET") {
        writes.push(`${init.method} ${path}`)
        return Response.json({ ...SNAPSHOT })
      }
      return Response.json(live)
    }
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      if (path.endsWith(`/${BACKUP_ID}/metadata.json`)) {
        return Response.json({
          TenantId: TENANT_A, Status: "Success",
          Items: { [`${FOLDER_NAME}/${ITEM_ID}`]: { file: "Example policy.json", hash: snapshotHash(SNAPSHOT) } },
        })
      }
      if (path.endsWith(`/${BACKUP_ID}/${FOLDER_NAME}/Example policy.json`)) return Response.json({ ...SNAPSHOT })
      return new Response(null, { status: 404 })
    }
    return new Response(null, { status: 404 })
  }
  vi.stubGlobal("fetch", fakeFetch)
  const host = new ApiHost({
    routes: {
      "/api/restore-validate": { POST: validate },
      "/api/restore-preview": { POST: preview },
      "/api/restore-backup": { POST: restore },
      "/api/mcp/read-backup": mcpBackupRoute,
      "/api/mcp/action-tools": mcpActionToolsRoute,
    },
  })
  const adapter = new McpRouteAdapter({
    host, tenants: () => [TENANT_A],
    profile: id => ({ tenantId: id, name: "Lab tenant", clientId: CLIENT_ID, storageAccountName: localStorageAccountName(id) }),
    requireEntitlement: async () => "pro",
  })
  const queue = new PendingActionQueue({ mcpExecute: createMcpActionExecutor(adapter) })
  const config: McpConfig = { enabled: true, mode: "guarded-actions", advancedHttpEnabled: false }
  const server = new McpServer({ name: "test", version: "1" })
  registerMcpTools(server, {
    adapter, activity: new McpActivity(), queue, mcpConfigValue: () => config,
    surfaceAction: () => undefined, disclaimerRequired: () => false,
    tenantInfo: () => ({ isActive: true, authState: "signed_in", disclaimerAccepted: true }),
  })
  const client = new Client({ name: "Fixture client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  closers.push(() => client.close(), () => server.close())
  const result = await client.callTool({
    name: "preview_restore",
    arguments: { tenantId: TENANT_A, backupId: BACKUP_ID, items: [{ folder: FOLDER_NAME, itemId: ITEM_ID }], mode: "replace" },
  }, CallToolResultSchema) as CallToolResult
  const structured = result.structuredContent as {
    previewId?: string
    items?: Array<{ predicted: string; blocker?: string }>
    error?: string
  }
  const planItem = structured.previewId ? queue.previewByRef(structured.previewId)?.mcpPlanData.mcpItems[0] : undefined
  return { structured, planItem, client, queue, live, writes }
}

describe("MCP missing-scope re-check helper", () => {
  const tokenWith = (scp: string) => `header.${Buffer.from(JSON.stringify({ scp })).toString("base64url")}.sig`
  it("reports the restore scope until a fresh token grants it", () => {
    expect(mcpMissingScopesForFolders(["ConditionalAccessPolicies"], grantedPermissions(tokenWith("User.Read"))))
      .toEqual(["Policy.Read.All", "Policy.ReadWrite.ConditionalAccess"])
    expect(mcpMissingScopesForFolders(
      ["ConditionalAccessPolicies"],
      grantedPermissions(tokenWith("Policy.Read.All Policy.ReadWrite.ConditionalAccess")),
    )).toEqual([])
  })
})

describe("MCP replace preview live-state handling", () => {
  it.each([false, true])("applies only the approved snapshot through the desktop routes (live drift %s)", async drift => {
    const { structured, planItem, client, queue, live, writes } = await previewWithLive("present", "Live policy")
    expect(structured.error).toBeUndefined()
    expect(planItem?.mcpPredicted).toBe("update_in_place")
    const request = client.callTool({ name: "request_restore", arguments: {
      tenantId: TENANT_A, previewId: structured.previewId, reason: "Restore the saved policy.",
    } }, CallToolResultSchema)
    await vi.waitFor(() => expect(queue.listPending()).toHaveLength(1))
    expect(writes).toEqual([])
    if (drift) live.displayName = "Changed after preview"
    const action = queue.listPending()[0]!
    await queue.approve(action.mcpActionRef, action.mcpPlanHash)
    expect((await request).structuredContent).toMatchObject({
      status: drift ? "failed" : "completed", correlationId: action.mcpActionRef,
      results: [{ itemId: ITEM_ID, outcome: drift ? "skipped_drifted" : "updated" }],
    })
    expect(writes).toEqual(drift ? [] : [expect.stringMatching(/^PATCH .*deviceConfigurations\/policy-1$/)])
  })

  it("keeps nested configuration changes, omits volatile fields and protects hidden values", () => {
    const before = { settings: [{ id: "one", description: "before" }], version: 1 }
    const after = { settings: [{ id: "two", description: "after" }], version: 2 }
    expect(liveFields(before, after, 4096).fields.map(change => change.field)).toEqual(["settings[0].description", "settings[0].id"])
    expect(liveFields({ scriptContent: "old script" }, { scriptContent: "new script" }, 4096).fields).toEqual([
      { field: "Redacted settings", oldValue: "[redacted by MCP policy]", newValue: "[redacted by MCP policy]" },
    ])
  })

  it("shows a description-only edit in both live comparison and restore direction", async () => {
    const { structured, client } = await previewWithLive("present", undefined, "Live description")
    expect(structured.items?.[0]).toMatchObject({
      predicted: "update_in_place", diffSummary: ['description: "Live description" → "Saved description"'],
    })
    const comparison = await client.callTool({
      name: "compare_backup_with_live",
      arguments: { tenantId: TENANT_A, backupId: BACKUP_ID, items: [{ folder: FOLDER_NAME, itemId: ITEM_ID }] },
    }, CallToolResultSchema)
    expect(comparison.structuredContent).toMatchObject({ items: [{
      status: "modified", fields: [{ field: "description", oldValue: "Saved description", newValue: "Live description" }],
    }] })
  })

  it("hashes a present live object", async () => {
    const { structured, planItem } = await previewWithLive("present")
    expect(structured.error).toBeUndefined()
    expect(planItem?.mcpLiveHash).toMatch(/^[a-f0-9]{64}$/)
    expect(planItem?.mcpPredicted).not.toBe("blocked")
  })

  it("records the absent sentinel when no live object exists", async () => {
    const { structured, planItem } = await previewWithLive("absent")
    expect(structured.error).toBeUndefined()
    expect(structured.items?.[0]?.predicted).toBe("recreate")
    expect(planItem?.mcpLiveHash).toBe("absent")
  })

  it("blocks the item when the live read fails", async () => {
    const { structured, planItem } = await previewWithLive("failed")
    expect(structured.items?.[0]).toMatchObject({
      predicted: "blocked", blocker: "Live state could not be read; preview again",
    })
    expect(planItem?.mcpLiveHash).toBeNull()
  })

  it("blocks the item when no Graph token is available", async () => {
    const { structured, planItem } = await previewWithLive("no-token")
    expect(structured.items?.[0]).toMatchObject({
      predicted: "blocked", blocker: "Live state could not be read; preview again",
    })
    expect(planItem?.mcpLiveHash).toBeNull()
  })
})
