import { afterEach, expect, it, vi } from "vitest"
import { ApiHost } from "../src/main/api/host"
import { AuditSink, setMainAuditSink } from "../src/main/api/audit-sink"
import { pendingEvents, setAuditOutboxStore } from "../src/portal/lib/audit/outbox"

const tenantId = "11111111-1111-1111-1111-111111111111"
afterEach(() => {
  setMainAuditSink(undefined)
  setAuditOutboxStore(undefined)
  vi.restoreAllMocks()
})

it.each([
  ["/api/audit/export", 200, "Export audit trail", "succeeded"],
  ["/api/download-backup", 200, "Export Intune audit archive", "succeeded"],
  ["/api/audit/cleanup", 500, "Clean up audit trail", "partial"],
  ["/api/audit/cleanup", 403, "Clean up audit trail", "refused"],
  ["/api/restore-backup", 403, "Write refused", "refused"],
] as const)("queues scoped %s audit records on storage failure (%i)", async (path, status, action, outcome) => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const sink = new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  })
  setMainAuditSink(sink)
  const host = new ApiHost({
    guard: () => status === 403 ? new Response(null, { status }) : null,
    routes: { [path]: { POST: () => new Response(null, { status, headers: { "x-audit-count": "5", "x-audit-partial": "1" } }) } },
  })
  const response = await host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST",
    body: JSON.stringify({ tenantId, auditArchiveFormat: "json", clientSecret: "never-stored", backupId: "backup-2026-09-24-120000" }) }))
  expect(response.status).toBe(status)
  const records = pendingEvents("store")
  expect(records.at(-1)).toMatchObject({ action, user: { tenantId, name: "Operator" }, details: { outcome, count: status === 403 ? 0 : 5 } })
  expect(JSON.stringify(records)).not.toContain("never-stored")
  if (action !== "Write refused") {
    expect(records[0]?.details?.outcome).toBe("started")
    expect(records[0]?.context.correlationId).toBe(records[1]?.context.correlationId)
  }
})
