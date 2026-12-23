import { createHash } from "node:crypto"
import JSZip from "jszip"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "../src/main/api/next-server-shim"
import { POST as restoreBackup } from "../src/portal/app/api/restore-backup/route"
import { POST as restoreValidate } from "../src/portal/app/api/restore-validate/route"
import { POST as restorePreview } from "../src/portal/app/api/restore-preview/route"
import { POST as listBackupContents } from "../src/portal/app/api/list-backup-contents/route"
import { POST as downloadBackup, setAuditArchiveSaver } from "../src/portal/app/api/download-backup/route"
import { POST as backupChanges } from "../src/portal/app/api/backup-changes/route"
import { UNTAGGED_BACKUP } from "../src/portal/lib/policies/backup-owner"
import { DOWNLOAD_CANCELLED_HEADER, MAX_BACKUP_ARCHIVE_BYTES } from "../src/shared/constants"
import { INVALID_MANIFEST_TENANT } from "../src/shared/backup-ownership"
import { AuditSink, setMainAuditSink } from "../src/main/api/audit-sink"
import { AuditStorageService } from "../src/portal/lib/audit/storage"
import { endlessBody } from "./helpers"

const OWN = "11111111-1111-1111-1111-111111111111"
const OTHER = "22222222-2222-2222-2222-222222222222"
const backupId = "backup-2026-09-25-120000"
const policyPath = `${backupId}/DeviceConfigurations/Example.json`
const snapshot = { id: "original", displayName: "Example", "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [] }
const base = { tenantId: OWN, appId: "app", clientSecret: "placeholder", storageAccountName: "storage", backupId, subscriptionId: "sub", resourceGroupName: "rg" }
const request = (path: string, data: object) => new NextRequest(`http://tenuvault.internal${path}`, { method: "POST", body: JSON.stringify(data) })
afterEach(() => {
  setMainAuditSink(undefined)
  setAuditArchiveSaver(undefined)
  vi.unstubAllGlobals()
})

/** Stubs token and blob reads; records every Graph call. */
function stubStorage(blobs: Record<string, unknown>) {
  const graph: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "test" })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      if (url.searchParams.get("comp") === "list") {
        const prefix = url.searchParams.get("prefix") ?? ""
        const names = Object.keys(blobs).filter((name) => name.startsWith(prefix))
        const body = url.searchParams.get("delimiter")
          ? [...new Set(names.map((name) => name.split("/")[0]))].map((name) => `<BlobPrefix><Name>${name}/</Name></BlobPrefix>`).join("")
          : names.map((name) => `<Blob><Name>${name}</Name><Properties><Content-Length>2</Content-Length></Properties></Blob>`).join("")
        return new Response(`<EnumerationResults><Blobs>${body}</Blobs><NextMarker></NextMarker></EnumerationResults>`)
      }
      const name = url.pathname.split("/").slice(2).map(decodeURIComponent).join("/")
      if (!(name in blobs)) return new Response("", { status: 404 })
      return Response.json(blobs[name])
    }
    graph.push(`${init?.method ?? "GET"} ${url.pathname}`)
    return Response.json({ id: "created" }, { status: 201 })
  }))
  return graph
}

const routes: Array<[string, (request: NextRequest) => Promise<Response>, object]> = [
  ["/api/restore-backup", restoreBackup as never, { restoreType: "selective", selectedPolicies: [{ path: policyPath }] }],
  ["/api/restore-validate", restoreValidate as never, {}],
  ["/api/restore-preview", restorePreview as never, { paths: [policyPath] }],
  ["/api/list-backup-contents", listBackupContents as never, {}],
  ["/api/download-backup", downloadBackup as never, {}],
  ["/api/backup-changes", backupChanges as never, {}],
]

it.each([false, true])("records preflight ownership refusal under the restore destination (cross tenant: %s)", async crossTenant => {
  const destination = crossTenant ? OTHER : OWN
  const graph = stubStorage(crossTenant ? { [`${backupId}/metadata.json`]: { TenantId: OTHER } } : {})
  const account = crossTenant ? "targetstore" : "sourcestore"
  const deliver = vi.fn<AuditStorageService["deliver"]>(async () => {})
  const bind = vi.fn((tenantId: string) => ({
    tenantId, storageAccountName: account, user: { id: tenantId, email: "", name: "Admin" },
  }))
  const transport = vi.fn(async () => Object.assign(new AuditStorageService({ storageAccountName: account, accessToken: "" }), { deliver }))
  setMainAuditSink(new AuditSink({ bind, transport }))
  const response = await restoreBackup(request("/api/restore-backup", {
    ...base,
    ...(crossTenant ? { targetTenants: [{ tenantId: OTHER, appId: OTHER }] } : { mode: "replace" }),
  }))
  expect(response.status).toBe(crossTenant ? 403 : 400)
  expect(graph).toEqual([])
  expect(bind.mock.calls).toEqual([[destination]])
  expect(transport).toHaveBeenCalledExactlyOnceWith(account, expect.objectContaining({
    eventType: "RESTORE_FAILED",
    user: expect.objectContaining({ tenantId: destination }),
    job: expect.objectContaining({ status: "failed", sourceBackupId: backupId, reason: "RESTORE_PREPARATION_FAILED" }),
  }))
  expect(deliver).toHaveBeenCalledTimes(1)
})

describe("backup routes refuse another tenant's backup", () => {
  it.each(routes)("%s answers 403 for a backup recorded for another tenant, before any Graph call", async (path, handler, extra) => {
    const graph = stubStorage({ [`${backupId}/metadata.json`]: { TenantId: OTHER, Status: "Success" }, [policyPath]: snapshot })
    const response = await handler(request(path, { ...base, ...extra }))
    expect(response.status).toBe(403)
    expect((await response.json()).error).toMatch(/another tenant/)
    expect(graph).toEqual([])
  })

  it.each(routes)("%s still serves the tenant's own backup", async (path, handler, extra) => {
    stubStorage({ [`${backupId}/metadata.json`]: { TenantId: OWN.toUpperCase(), Status: "Success" }, [policyPath]: snapshot })
    const response = await handler(request(path, { ...base, ...extra }))
    expect(response.status).not.toBe(403)
  })

  it("compares changes only with an older backup of the same tenant", async () => {
    const older = "backup-2026-09-24-120000"
    const foreign = "backup-2026-09-25-000000"
    const fingerprint = (tenantId: string) => ({ TenantId: tenantId, Status: "Success", Items: {}, SkippedTypes: [], FailedTypes: [], ExcludedTypes: [] })
    stubStorage({
      [`${backupId}/metadata.json`]: fingerprint(OWN),
      [`${foreign}/metadata.json`]: fingerprint(OTHER),
      [`${older}/metadata.json`]: fingerprint(OWN),
    })
    const response = await backupChanges(request("/api/backup-changes", base))
    expect(response.status).toBe(200)
    expect((await response.json()).comparedWith).toBe(older)
  })

})

describe("backups without metadata and unreadable metadata", () => {
  const marker = `${backupId}/.tenuvault-owner.json`

  it.each(routes)("%s refuses a backup without metadata whose ownership marker names another tenant", async (path, handler, extra) => {
    const graph = stubStorage({ [marker]: { TenantId: OTHER }, [policyPath]: snapshot })
    const response = await handler(request(path, { ...base, ...extra }))
    expect(response.status).toBe(403)
    expect(graph).toEqual([])
  })

  it.each(routes)("%s refuses metadata sealed for another tenant instead of treating it as legacy", async (path, handler, extra) => {
    stubStorage({ [policyPath]: snapshot })
    const sealed = Object.assign(new Error("sealed"), { name: "FetchApplicationError" })
    const inner = globalThis.fetch
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("metadata.json") ? Promise.reject(sealed) : inner(input, init)))
    const response = await handler(request(path, { ...base, ...extra }))
    expect(response.status).toBe(403)
  })

  it("revert-policy refuses to restore a file from another tenant's backup", async () => {
    const { POST: revertPolicy } = await import("../src/portal/app/api/revert-policy/route")
    const graph = stubStorage({ [`${backupId}/metadata.json`]: { TenantId: OTHER }, [policyPath]: snapshot })
    const response = await revertPolicy(request("/api/revert-policy", { ...base, action: "restore", policyId: "original", policyType: "DeviceConfigurations", backupPath: policyPath }) as never)
    expect(response.status).toBe(403)
    expect(graph).toEqual([])
  })
})

describe("positive ownership for changes to live policies", () => {
  it("refuses a restore whose ownership marker is oversized with 413, before any Graph call, reading it only to the cap", async () => {
    const graph = stubStorage({ [policyPath]: snapshot })
    const served = globalThis.fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    const big = endlessBody(40, new TextEncoder().encode('{"TenantId":"'))
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("/.tenuvault-owner.json") ? new Response(big.body) : served(input, init)))
    const response = await restoreBackup(request("/api/restore-backup", { ...base, restoreType: "selective", selectedPolicies: [{ path: policyPath }] }))
    expect(response.status).toBe(413)
    expect(graph).toEqual([])
    expect(big.pulled()).toBeLessThan(40)
  })

  it("previews a backup that records no tenant as copy only, with the reason", async () => {
    stubStorage({ [policyPath]: snapshot })
    const { items } = await (await restorePreview(request("/api/restore-preview", { ...base, paths: [policyPath] }))).json()
    expect(items[0].replaceBlocker).toBe(UNTAGGED_BACKUP)
    expect(items[0].blocker).toBeUndefined()
  })

  it.each([
    ["the manifest", { [`${backupId}/metadata.json`]: { TenantId: OWN, Status: "Success" } }],
    ["the ownership marker", { [`${backupId}/.tenuvault-owner.json`]: { TenantId: OWN } }],
  ])("offers replace for a backup whose %s names this tenant", async (_kind, evidence) => {
    stubStorage({ ...evidence, [policyPath]: snapshot })
    const { items } = await (await restorePreview(request("/api/restore-preview", { ...base, paths: [policyPath] }))).json()
    expect(items[0].replaceBlocker).toBeUndefined()
  })

  it("treats this tenant's own store on this device as ownership evidence", async () => {
    stubStorage({ [policyPath]: snapshot })
    const { items } = await (await restorePreview(request("/api/restore-preview", { ...base, storageAccountName: `tvlocal-${OWN}`, paths: [policyPath] }))).json()
    expect(items[0].replaceBlocker).toBeUndefined()
  })
})

describe("ownership is settled before other files are read", () => {
  it("download refuses unreadable metadata without reading other files", async () => {
    const reads: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "test" })
      if (url.searchParams.get("comp") === "list") return new Response(`<Blobs><Blob><Name>${backupId}/metadata.json</Name></Blob><Blob><Name>${policyPath}</Name></Blob></Blobs>`)
      reads.push(url.pathname)
      return url.pathname.endsWith("metadata.json") ? new Response("not json") : Response.json(snapshot)
    }))
    const response = await downloadBackup(request("/api/download-backup", base))
    expect(response.status).toBe(500)
    expect(reads).not.toContain(`/intune-backups/${policyPath}`)
  })

  it.each(["", "   "])("download refuses metadata with the blank tenant %j as invalid, even when the marker names this tenant", async (tenant) => {
    const reads: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "test" })
      if (url.searchParams.get("comp") === "list") return new Response(`<Blobs><Blob><Name>${backupId}/metadata.json</Name></Blob><Blob><Name>${policyPath}</Name></Blob></Blobs>`)
      reads.push(url.pathname)
      if (url.pathname.endsWith("metadata.json")) return Response.json({ TenantId: tenant, Status: "Success" })
      if (url.pathname.endsWith(".tenuvault-owner.json")) return Response.json({ TenantId: OWN })
      return Response.json(snapshot)
    }))
    const response = await downloadBackup(request("/api/download-backup", base))
    expect(response.status).toBe(403)
    expect((await response.json()).error).toBe(INVALID_MANIFEST_TENANT)
    expect(reads).not.toContain(`/intune-backups/${policyPath}`)
  })

  it("backup changes places an older backup that records no tenant by its ownership marker", async () => {
    const untagged = "backup-2026-09-24-120000"
    const legacy = "backup-2026-09-23-120000"
    const fingerprint = (tenantId?: string) => ({ ...(tenantId ? { TenantId: tenantId } : {}), Status: "Success", Items: {}, SkippedTypes: [], FailedTypes: [], ExcludedTypes: [] })
    stubStorage({
      [`${backupId}/metadata.json`]: fingerprint(OWN),
      [`${untagged}/metadata.json`]: fingerprint(),
      [`${untagged}/.tenuvault-owner.json`]: { TenantId: OTHER },
      [`${legacy}/metadata.json`]: fingerprint(),
    })
    const response = await backupChanges(request("/api/backup-changes", base))
    expect(response.status).toBe(200)
    expect((await response.json()).comparedWith).toBe(legacy)
  })
})

it("exports an owned audit archive as JSON and spreadsheet-safe CSV", async () => {
  const window = { from: "2026-09-25T11:00:00.000Z", to: "2026-09-25T12:00:00.000Z", count: 1 }
  const archive = { window, value: [{ id: "event", activityDateTime: window.to, activity: "Change policy", actor: { userPrincipalName: "=Contoso" }, resources: [] }] }
  const save = vi.fn(async (_content: string, _filename: string) => ({ saved: true }))
  setAuditArchiveSaver(save)
  const blobs: Record<string, unknown> = { [`${backupId}/metadata.json`]: { TenantId: OWN, AuditArchive: { ...window, sha256: createHash("sha256").update(JSON.stringify(archive)).digest("hex") } }, [`${backupId}/AuditEvents/auditEvents.json`]: archive }
  stubStorage(blobs)
  const send = (format: string, tenantId = OWN) => downloadBackup(request("/api/download-backup", { ...base, tenantId, auditArchiveFormat: format }))
  expect((await send("json", OTHER)).status).toBe(403)
  expect(save).not.toHaveBeenCalled()
  expect((await send("json")).status).toBe(200)
  expect(save).toHaveBeenLastCalledWith(JSON.stringify(archive), `${backupId}-intune-audit.json`)
  expect((await send("csv")).status).toBe(200)
  expect(save).toHaveBeenLastCalledWith(expect.stringContaining("'=Contoso"), `${backupId}-intune-audit.csv`)
  // Both formats name a cancelled dialog the way the operation history looks for it.
  expect((await send("csv")).headers.get(DOWNLOAD_CANCELLED_HEADER)).toBeNull()
  save.mockResolvedValue({ saved: false })
  for (const format of ["json", "csv"]) {
    const cancelled = await send(format)
    expect(await cancelled.json()).toMatchObject({ saved: false })
    expect(cancelled.headers.get(DOWNLOAD_CANCELLED_HEADER)).toBe("1")
  }
  save.mockResolvedValue({ saved: true })
  // An export can serve as evidence, so a file changed after the backup is refused.
  save.mockClear()
  blobs[`${backupId}/AuditEvents/auditEvents.json`] = { window, value: [{ ...archive.value[0]!, id: "other" }] }
  stubStorage(blobs)
  expect((await send("json")).status).toBe(500)
  expect(save).not.toHaveBeenCalled()
  // The same holds for a ZIP of the whole backup, which the import would refuse.
  const zip = () => downloadBackup(request("/api/download-backup", base))
  expect((await zip()).status).toBe(502)
  delete blobs[`${backupId}/AuditEvents/auditEvents.json`]
  stubStorage(blobs)
  const missing = await zip()
  expect(missing.status).toBe(502)
  expect((await missing.json()).error).toContain("Intune audit events are missing or were changed")
  blobs[`${backupId}/AuditEvents/auditEvents.json`] = archive
  stubStorage(blobs)
  expect((await zip()).status).toBe(200)
  // The validation of a backup checks the file too, apart from the policies.
  const validate = async () => (await restoreValidate(request("/api/restore-validate", base) as never)).json()
  const intact = await validate()
  expect(intact.manifest.detail).not.toContain("audit events")
  blobs[`${backupId}/AuditEvents/auditEvents.json`] = { window, value: [] }
  stubStorage(blobs)
  expect(await validate()).toMatchObject({ ok: false, manifest: { ok: false, detail: expect.stringContaining("audit events are missing or were changed") } })
  delete blobs[`${backupId}/AuditEvents/auditEvents.json`]
  stubStorage(blobs)
  expect(await validate()).toMatchObject({ ok: false, manifest: { ok: false, detail: expect.stringContaining("audit events are missing or were changed") } })
  blobs[`${backupId}/AuditEvents/auditEvents.json`] = archive
  stubStorage(blobs)
  // A failed read says nothing about the file.
  const stubbed = fetch
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("auditEvents.json") ? new Response("", { status: 503 }) : stubbed(input, init)))
  expect(await validate()).toMatchObject({ ok: false, manifest: { detail: expect.stringContaining("audit events could not be read") } })
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("auditEvents.json")
    ? new Response(null, { headers: { "content-length": String(MAX_BACKUP_ARCHIVE_BYTES + 1) } })
    : stubbed(input, init)))
  expect(await validate()).toMatchObject({ ok: false, manifest: { ok: false, detail: expect.stringContaining("The Intune audit archive reached its size limit.") } })
  stubStorage(blobs)
  // A file no manifest names is left out, like the import does.
  blobs[`${backupId}/metadata.json`] = { TenantId: OWN, AuditArchiveWarning: true }
  stubStorage(blobs)
  const leftover = await zip()
  expect(leftover.status).toBe(200)
  const names = Object.keys((await JSZip.loadAsync(await leftover.arrayBuffer())).files)
  expect(names).toContain("metadata.json")
  expect(names).not.toContain("AuditEvents/auditEvents.json")
})
