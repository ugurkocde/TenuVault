import { serviceResponse } from "../src/shared/history-response"
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { compareLargePage } from "../src/main/backup/large-page"
import { compareDocuments } from "../src/main/documentation/compare"
import { McpBackupReader } from "../src/main/mcp/backup-reader"
import { diffBackupPage } from "../src/main/mcp/backup-diff"
import { compareWithLive } from "../src/main/mcp/live-comparison"
import { projectSnapshot } from "../src/main/managed-backup/projection"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { ApiHost } from "../src/main/api/host"
import * as changes from "../src/portal/app/api/backup-changes/route"
import * as drift from "../src/portal/app/api/detect-drifts/route"
import { serviceComparison, SERVICE_REDACTED as hidden } from "../src/shared/redaction"
import { INTERNAL_API_ORIGIN } from "../src/shared/constants"
import type { TenantDocument } from "../src/shared/documentation"

const tenantId = randomUUID(), id = randomUUID(), folder = "DeviceConfigurations"
const older = "backup-2026-03-01-010101", newer = "backup-2026-03-02-010101"
const signal = new AbortController().signal
const context = { tenantId, appId: tenantId, clientSecret: "fixture", storageAccountName: "example", signal }
const host = new ApiHost({ routes: { "/api/backup-changes": changes, "/api/detect-drifts": drift } })
afterEach(() => vi.unstubAllGlobals())

it("ignores structured service placeholders when comparing an application policy with live settings", async () => {
  const folder = "AppConfigurationPolicies"
  const live = { id, displayName: "Example", assignments: [], encodedSettingXml: Buffer.from("<settings/>").toString("base64"), payloadJson: "{}" }
  const snapshot = projectSnapshot(folder, live, Buffer.alloc(32))
  expect(snapshot).toMatchObject({ encodedSettingXml: { format: "xml", content: hidden }, payloadJson: { format: "json", content: hidden } })
  const reader = McpBackupReader.fromOwnership(older, { ok: true, owned: true, metadata: { RedactedFolders: [folder] } },
    async () => Response.json(snapshot))
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    Response.json(String(input).includes("login.microsoftonline.com") ? { access_token: "fixture" } : live))
  const compare = () => executionMetadata.run({ mcpGraphGrant: () => ({ kind: "delegated", permissions: new Set(["DeviceManagementApps.Read.All"]) }) },
    () => compareWithLive(context, reader, [{ folder, itemId: id, path: older + "/" + folder + "/" + id + ".json", displayName: "Example", fingerprint: "a" }]))
  expect((await compare()).items).toMatchObject([{ status: "matches", fields: [] }])
  live.displayName = "Changed"
  expect((await compare()).items).toMatchObject([{ status: "modified", fields: [{ field: "displayName" }] }])
})

it("only hides exact structured placeholders from projected comparisons on either side", () => {
  const projected = { value: { format: "json", content: hidden } }
  const raw: Record<string, unknown> = { value: "payload" }
  expect(serviceComparison(true, raw, projected)).toEqual([{}, {}])
  expect(serviceComparison(false, raw, projected)).toEqual([raw, projected])
  for (const value of [{ ...projected.value, visible: true }, { format: "other", content: hidden }]) {
    expect(serviceComparison(true, raw, { value })[0]).toEqual(raw)
  }
})

it.each([
  ["visible", hidden, false], [hidden, "visible", false], [undefined, hidden, false], [hidden, undefined, false],
  ["visible", "[redacted]", true], ["first", "second", true],
] as const)("compares %s to %s consistently across shared history readers", async (left, right, changed) => {
  const snapshot = (value?: string) => ({ id, displayName: "Example", ...(value !== undefined && { platforms: value }) })
  const file = id + ".json"
  const entry = (backup: string) => ({ id, file, hash: (backup === older ? "A" : "B").repeat(22) })
  const metadata = (backup: string) => ({ TenantId: tenantId, BackupFolder: backup, Status: "Success",
    Scope: { Included: [folder], Excluded: [] }, RedactedFolders: [folder], Items: { [folder + "/" + id]: entry(backup) } })
  const read = (backup: string) => async (path: string) => path.startsWith("_index/") ? [entry(backup)] : snapshot(backup === older ? left : right)
  const large = { RedactedFolders: [folder], LargeItems: { [folder]: { version: 1, count: 1, shards: 1, complete: true } } }
  const bytes = (backup: string) => async (path: string) => Buffer.from(JSON.stringify(await read(backup)(path)))
  const page = await compareLargePage(folder, large, large, [0, 0], bytes(older), bytes(newer))
  expect(page.changes.length, "large page").toBe(Number(changed))
  const document = (backupId: string, value?: string): TenantDocument => ({
    backupId, tenantId, tenantName: "Example", capturedAt: backupId.slice(7, 17), generatedAt: "", version: "", warnings: [],
    sections: [{ folder, projected: true, label: folder, status: "complete", warnings: [], items: [{ id, name: "Example", assignments: [],
      fields: value === undefined ? [] : [{ label: "Platforms", value }, { label: "Catalog", value, setting: { definitionId: "catalog" } }] }] }],
  })
  const report = compareDocuments(document(older, left), document(newer, right))
  expect(report.sections[1]!.items.length, "documentation").toBe(Number(changed))
  const reader = (backup: string) => McpBackupReader.fromOwnership(backup, { ok: true, owned: true, metadata: metadata(backup) },
    async path => Response.json(await read(backup)(path)))
  const result = await diffBackupPage(reader(newer), [{ before: reader(older), folders: new Set([folder]) }],
    { offset: 0, limit: 10 }, tenantId, signal)
  expect(result.summary.modified, "MCP backup diff").toBe(Number(changed))
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.host === "login.microsoftonline.com") return Response.json({ access_token: "fixture" })
    if (url.host === "graph.microsoft.com") return Response.json(url.pathname.endsWith("/assignments") ? { value: [] } : snapshot(right))
    if (url.origin === INTERNAL_API_ORIGIN) return new Response(null, { status: 404 })
    if (url.search) {
      const prefix = url.searchParams.get("prefix") ?? ""
      return new Response("<EnumerationResults>" + [older, newer].filter(name => (name + "/").startsWith(prefix)).map(name =>
        url.searchParams.has("delimiter") ? `<BlobPrefix><Name>${name}/</Name></BlobPrefix>` :
          `<Blob><Name>${name}/${folder}/${file}</Name><Properties><Content-Length>10</Content-Length></Properties></Blob>`).join("") + "</EnumerationResults>")
    }
    const backup = url.pathname.includes(older) ? older : newer
    if (init?.method === "POST") throw new Error("Unexpected write")
    return serviceResponse(Response.json(url.pathname.endsWith("metadata.json") ? metadata(backup) : await read(backup)(url.pathname)))
  })
  const live = await executionMetadata.run({ mcpGraphGrant: () => ({ kind: "delegated", permissions: new Set(["DeviceManagementConfiguration.Read.All"]) }) },
    () => compareWithLive(context, reader(older), [{ folder, itemId: id, path: older + "/" + folder + "/" + file, displayName: "Example", fingerprint: "a" }]))
  expect(live.items[0]?.status, JSON.stringify(live)).toBe(changed ? "modified" : "matches")
  for (const [route, documentItems] of [["backup-changes", false], ["detect-drifts", false], ["detect-drifts", true]] as const) {
    const response = await host.dispatch(new Request(INTERNAL_API_ORIGIN + "/api/" + route, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...context, backupId: newer, baseline: older, comparison: newer, documentItems }),
    }))
    const data = await response.json()
    expect(response.ok, JSON.stringify(data)).toBe(true)
    expect((data.changes ?? data.drifts).length, route + JSON.stringify(data)).toBe(Number(changed))
  }
})
