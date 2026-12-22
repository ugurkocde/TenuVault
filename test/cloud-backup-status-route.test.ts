import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "../src/main/api/next-server-shim"
import { POST } from "../src/portal/app/api/cloud-backup-status/route"

const TENANT = "11111111-1111-1111-1111-111111111111"
const OTHER = "33333333-3333-3333-3333-333333333333"

afterEach(() => vi.unstubAllGlobals())

function statusBody(tenantId: string) {
  return {
    LastRunAt: "2026-10-30T02:02:00.000Z",
    LastStatus: "Success",
    LastMessage: "Backup Success, 42 policies.",
    BackupFolder: "backup-2026-10-30-020000",
    RunbookVersion: "1.0.0",
    Source: "TenuVault Cloud Backup",
    TenantId: tenantId,
  }
}

function serve(blob: (url: string) => Response) {
  const urls: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    if (url.includes("login.microsoftonline.com")) return Response.json({ access_token: "token" })
    return blob(url)
  }))
  return urls
}

const request = (body: Record<string, unknown>) =>
  new NextRequest("http://tenuvault.internal/api/cloud-backup-status", { method: "POST", body: JSON.stringify(body) })
const valid = { tenantId: TENANT, appId: "app", clientSecret: "test", storageAccountName: "tvbkp123" }

describe("cloud-backup-status route", () => {
  it("reads this tenant's per tenant status blob and nothing else", async () => {
    const urls = serve(() => Response.json(statusBody(TENANT)))
    const data = await (await POST(request(valid))).json()
    expect(data.cloudStatus).toMatchObject({ lastStatus: "Success", backupFolder: "backup-2026-10-30-020000" })
    expect(urls[1]).toContain("/intune-backups/cloud-backup-status-11111111.json")
    expect(urls[2]).toContain("/intune-backups/cloud-backup-copy-status-11111111.json")
    expect(urls).toHaveLength(3)
  })

  it("reports the last second copy of any run, also when only profiles have run", async () => {
    const copy = { TenantId: TENANT, Source: "TenuVault Cloud Backup", LastRunAt: "2026-12-22T01:00:00.000Z", SecondaryCopy: "Failed", SecondaryStorageAccount: "copystore", SecondaryContainer: "intune-backups" }
    const lastCopy = { lastRunAt: copy.LastRunAt, storageAccount: "copystore", container: "intune-backups", result: "Failed" }
    const answer = (status: Response, second: Response) => { serve(url => url.includes("copy-status") ? second : status); return POST(request(valid)) }
    expect(await (await answer(Response.json(statusBody(TENANT)), Response.json(copy))).json()).toMatchObject({ cloudStatus: { lastStatus: "Success" }, secondaryCopy: lastCopy })
    expect(await (await answer(new Response(null, { status: 404 }), Response.json(copy))).json()).toEqual({ cloudStatus: null, secondaryCopy: lastCopy })
    expect((await (await answer(Response.json(statusBody(TENANT)), Response.json({ ...copy, TenantId: OTHER }))).json()).secondaryCopy).toBeNull()
    // A result that cannot be read never hides the run's own status, and is not "no copy yet".
    for (const second of [new Response(null, { status: 403 }), new Response("not JSON")]) {
      const { cloudStatus, ...copyState } = await (await answer(Response.json(statusBody(TENANT)), second)).json()
      expect(cloudStatus).toMatchObject({ lastStatus: "Success" })
      expect(copyState).toEqual({ secondaryCopyUnavailable: true })
    }
    expect((await answer(new Response(null, { status: 403 }), Response.json(copy))).status).toBe(502)
  })

  it("reports audit health only for the run in Schedule status", async () => {
    const runId = "99999999-9999-4999-8999-999999999999"
    const schedule = { ...statusBody(TENANT), RunId: runId, AuditCapability: true, AuditStatusInResults: true }
    const audit = { TenantId: TENANT, RunId: runId, AuditPending: 2, AuditReceiptFailed: true }
    const urls = serve(url => Response.json(url.includes("/audit-status/") ? audit : schedule))
    expect((await (await POST(request(valid))).json()).cloudStatus).toMatchObject({
      lastStatus: "Success", auditPending: 2, auditReceiptFailed: true,
    })
    expect(urls[3]).toContain(`/tenuvault-backup-results/audit-status/${TENANT}/${runId}.json`)
    for (const sidecar of [Response.json({ ...audit, RunId: OTHER }), new Response(null, { status: 403 })]) {
      serve(url => url.includes("/audit-status/") ? sidecar : Response.json(schedule))
      const { cloudStatus } = await (await POST(request(valid))).json()
      expect(cloudStatus).toMatchObject({ lastStatus: "Success", auditStatusUnavailable: true })
      expect(cloudStatus.auditPending).toBeUndefined()
    }
  })

  it("reports no cloud run yet on 404 and never another tenant's status", async () => {
    serve(() => new Response("", { status: 404 }))
    expect((await (await POST(request(valid))).json()).cloudStatus).toBeNull()
    serve(() => Response.json(statusBody(OTHER)))
    expect((await (await POST(request(valid))).json()).cloudStatus).toBeNull()
  })

  it("refuses malformed requests before any fetch", async () => {
    const urls = serve(() => Response.json(statusBody(TENANT)))
    expect((await POST(request({ ...valid, tenantId: "nope" }))).status).toBe(400)
    expect((await POST(request({ ...valid, storageAccountName: "Bad Account!" }))).status).toBe(400)
    expect(urls).toHaveLength(0)
  })
})
