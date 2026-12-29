import { afterEach, expect, it, vi } from "vitest"
import { fakeDeps, TENANT_A as tenantId } from "./feature-helpers"
import { DesktopCopies } from "../src/main/managed-backup/desktop"
import { BackupKeys } from "../src/main/backup/keys"
import { memoryStore } from "./helpers"
import { AccessGate } from "../src/main/managed-backup/gate"
import { sharedHistory } from "../src/main/managed-backup/history"
import { ApiHost } from "../src/main/api/host"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { readDocument } from "../src/main/documentation/reader"
import { openSources } from "../src/main/documentation/storage"
import { routes as reports } from "../src/main/features/reports"
import { DELEGATED_CLIENT_SECRET, INTERNAL_API_ORIGIN, localStorageAccountName } from "../src/shared/constants"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import * as list from "../src/portal/app/api/list-backups/route"
import * as contents from "../src/portal/app/api/list-backup-contents/route"
import * as changes from "../src/portal/app/api/backup-changes/route"
import * as drift from "../src/portal/app/api/detect-drifts/route"
import * as preview from "../src/portal/app/api/restore-preview/route"
import * as inventory from "../src/portal/app/api/large-backup-page/route"
import * as download from "../src/portal/app/api/download-backup/route"

const older = "backup-2026-03-01-010101", newer = "backup-2026-03-02-010101", folder = "DeviceConfigurations"
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each(["azure", "local", "operators", "macOS", "lab"])("preserves direct %s route results", async mode => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
  const storageAccountName = mode === "local" ? localStorageAccountName(tenantId) : "direct" + mode.toLowerCase()
  const profile = { tenantId, clientId: tenantId, name: "Example", storageAccountName }
  const credentials = { tenantId, storageAccountName, appId: tenantId, clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local" }
  const post = (path: string, extra: object = {}) => fetch(INTERNAL_API_ORIGIN + path, { method: "POST", body: JSON.stringify({ ...credentials, ...extra }) })
  const deps = fakeDeps({ tenant: () => profile, api: (path, _, body) => post(path, body) })
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected service call") }
  const gate = new AccessGate({ enabled: !["macOS", "lab"].includes(mode), tenants: () => [tenantId],
    mode: async () => mode === "operators" ? "operators" : "none", read: unexpected, selection: () => ({ services: ["intune"] }), jobTenant: () => undefined })
  const host = new ApiHost({ guard: (req, meta) => gate.guard(req, meta.trigger, meta),
    bindAccess: (req, body, meta) => gate.bindAccess(new URL(req.url).pathname, JSON.parse(body), meta), routes: { ...reports(deps), "/api/list-backups": list, "/api/list-backup-contents": contents,
    "/api/backup-changes": changes, "/api/detect-drifts": drift, "/api/restore-preview": preview, "/api/large-backup-page": inventory, "/api/download-backup": download } })
  const files = new Map<string, string>()
  for (const backup of [older, newer]) {
    const id = backup === older ? "old" : "new"
    const item = { id, displayName: id }
    files.set(backup + "/" + folder + "/" + id + ".json", JSON.stringify(item))
    files.set(backup + "/metadata.json", JSON.stringify({ TenantId: tenantId, BackupFolder: backup, Status: "Success",
      Scope: { Included: [folder], Excluded: [] }, Items: { [folder + "/" + id]: { file: id + ".json", hash: snapshotHash(item) } } }))
  }
  let markerReads = 0
  let failure = ""
  const storage: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.pathname === "/intune-backups") {
      if (!url.searchParams.has("comp")) return new Response(null, { headers: { "x-tenuvault-unreadable-files": "0" } })
      const prefix = url.searchParams.get("prefix") ?? ""
      const rows = url.searchParams.has("delimiter") ? [older, newer].map(id => `<BlobPrefix><Name>${id}/</Name></BlobPrefix>`) :
        [...files].filter(([name]) => name.startsWith(prefix)).map(([name, value]) =>
          `<Blob><Name>${name}</Name><Properties><Etag>v1</Etag><Content-Length>${value.length}</Content-Length></Properties></Blob>`)
      return new Response("<EnumerationResults><Blobs>" + rows.join("") + "</Blobs></EnumerationResults>")
    }
    if (url.pathname.endsWith("/.tenuvault-owner.json")) markerReads++
    const value = files.get(url.pathname.slice("/intune-backups/".length))
    if (url.pathname.includes("/" + folder + "/")) {
      if (failure === "unreadable") throw new Error("unreadable")
      if (failure === "malformed") return new Response("{")
      if (failure) return new Response(null, { status: Number(failure) })
    }
    return value ? new Response(value) : new Response(null, { status: 404 })
  }
  vi.stubGlobal("fetch", createBridgedFetch({ history: sharedHistory(gate, () => unexpected), fetch: storage, handleLocalBlob: storage, dispatch: req => host.dispatch(req),
    getDelegatedToken: async () => ({ accessToken: "fixture", expiresOn: null }) }))
  const results = []
  for (failure of ["", "unreadable", "malformed", "404", "503"]) {
    const result = []
    for (const route of ["list-backups", "list-backup-contents", "backup-changes", "detect-drifts", "restore-preview", "download-backup", "reports"]) {
      const response = await post("/api/" + route, { backupId: newer, baseline: older, comparison: newer, summary: true,
        paths: [newer + "/" + folder + "/new.json"], ...(route === "reports" && { action: "generate" }) })
      const data = await response.json().catch(() => null)
      result.push([response.status, data?.backups?.map((row: any) => row.totalPolicies) ?? data?.totalPolicies ??
        data?.changes?.map((row: any) => row.change) ?? data?.drifts?.map((row: any) => row.changeType) ??
        data?.items?.map((row: any) => row.error || row.snapshot?.id || row.name) ?? data?.report?.counts ?? data?.error ?? response.headers.get("content-type")])
    }
    const { storage: source } = openSources(profile, "fixture", fetch, new AbortController().signal)
    result.push(await readDocument(source, newer, [folder], "2026-01-01", "1").then(doc => doc.sections[0]?.items.length, error => error.message))
    results.push(result)
  }
  // Recorded against origin/main 1f190b6d1 with these same storage responses.
  const failed = "This snapshot could not be read or assessed."
  const missing = "The backup file could not be read."
  const expected = (snapshot: string, zip: boolean) => [
    [200, [1, 1]], [200, 1], [200, ["removed", "added"]], [200, ["added", "deleted"]], [200, [snapshot]],
    zip ? [200, "application/zip"] : [502, "Download failed: 1 backup files could not be read. Retry to download a complete archive."],
    [200, { added: 1, modified: 0, deleted: 1, critical: 0, attributed: 0 }],
    snapshot === "new" ? 1 : "No usable items or confirmed empty collections remain in this selection.",
  ]
  expect(results).toEqual([expected("new", true), expected(failed, false), expected(failed, true), expected(missing, false), expected(missing, false)])

  failure = ""
  const review = await post("/api/restore-preview", { backupId: newer, paths: [newer + "/" + folder + "/new.json"], driftReview: true })
  const membership = await post("/api/large-backup-page", { baseline: older, backupId: newer, folder: "Groups", groupId: tenantId })
  const checked = await review.json()
  const extra = [review.status, checked.items?.[0]?.error, membership.status, (await membership.json()).error]
  expect(extra).toEqual([200, failed, 400, "Both backups must completely cover this inventory"])
  files.delete(older + "/metadata.json")
  files.set(older + "/.tenuvault-owner.json", JSON.stringify({ TenantId: tenantId, BackupFolder: older }))
  for (let i = 0; i < 2; i++) expect((await post("/api/list-backups", { summary: true })).status).toBe(200)
  expect(markerReads).toBe(1)
})

it.each(["standalone", "authorized", "refused"])("checks holds after failed delivery unless access was refused (%s)", async mode => {
  const store = memoryStore()
  const afterDelivery = vi.fn()
  const copies = new DesktopCopies({
    store, keys: new BackupKeys(store), path: ":memory:", primary: () => "/primary",
    account: () => undefined, allowed: () => true, afterDelivery,
    authorize: mode === "standalone" ? undefined : async () => { if (mode === "refused") throw new Error("Denied") },
    source: () => { throw new Error("Unexpected read") },
  })
  vi.spyOn(copies, "configs").mockImplementation(() => { throw new Error("Delivery failed") })
  await expect(copies.deliver(tenantId)).rejects.toThrow(mode === "refused" ? "Denied" : "Delivery failed")
  expect(afterDelivery).toHaveBeenCalledTimes(mode === "refused" ? 0 : 1)
})
