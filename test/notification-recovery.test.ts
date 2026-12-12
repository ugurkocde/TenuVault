import { expect, it } from "vitest"
import { call, fakeDeps, seedRecords, TENANT_A } from "./feature-helpers"
import { routes } from "../src/main/features/notifications"
import { DOMAINS } from "../src/main/features/domains"
import { MAX_RECORDS } from "../src/main/features/records"
import { auditWatchOf, emit, flushOutbox, outboxOf, pollAuditWatch, saveAuditWatch } from "../src/main/features/notifications/service"
import { readAudit } from "../src/main/features/reports"
import { testEvent } from "../src/shared/notifications/envelope"
import { graphCaller } from "../src/portal/lib/policies/graph-restore"

function almostFullQueue() {
  const deps = fakeDeps()
  const local = {
    title: "Local", kind: "local", enabled: true, status: "enabled", summary: "", deliveries: [], lastDelivery: null,
    url: null, headerName: null, headerValue: null, signRequests: false, recipients: [],
  }
  const channels = seedRecords(deps, DOMAINS.notificationChannels, TENANT_A, [local, { ...local, title: "Second" }])
  const envelope = testEvent({ tenantId: TENANT_A, occurredAt: deps.now().toISOString(), channelTitle: "Local", source: "desktop" })
  const channelId = channels[0]!.id
  seedRecords(deps, DOMAINS.notificationOutbox, TENANT_A, Array.from({ length: MAX_RECORDS - 1 }, (_, i) => ({
    eventId: "await-" + i, channelId, channelTitle: "Local", state: "pending", nextAttemptAt: "2026-10-01T00:00:00Z",
    envelope: { ...envelope, eventId: "await-" + i }, attempts: 0, lastError: null, lastStatus: null, sentAt: null,
  })))
  return { deps, channels, channelId, envelope }
}

it("deduplicates pending and sent alerts and reclaims a completed slot before inserting", async () => {
  const { deps, channelId, envelope } = almostFullQueue()
  const ids = { channelIds: [channelId, channelId], deferFlush: true }
  expect(await emit(deps, TENANT_A, envelope, ids)).toBe(1)
  expect(await emit(deps, TENANT_A, envelope, ids)).toBe(0)
  const status = async () => (await call(routes(deps), "/api/notifications", { tenantId: TENANT_A, action: "get-status" })).body
  expect((await status()).deliveryQueueFull).toBe(true)
  expect(await flushOutbox(deps, TENANT_A)).toEqual({ sent: 1, failed: 0 })
  expect((await status()).deliveryQueueFull).toBe(false)
  expect(await emit(deps, TENANT_A, envelope, ids)).toBe(0)
  expect(await emit(deps, TENANT_A, { ...envelope, eventId: "next" }, ids)).toBe(1)
  const pending = outboxOf(deps, TENANT_A)
  expect(pending).toHaveLength(MAX_RECORDS)
  expect(pending.every((e) => e.state === "pending")).toBe(true)
  expect(pending.at(-1)?.eventId).toBe("next")
})

it("keeps all pending alerts and avoids partial delivery when there are too few slots", async () => {
  const { deps, channels, channelId, envelope } = almostFullQueue()
  const both = { channelIds: channels.map(c => c.id), deferFlush: true }
  await expect(emit(deps, TENANT_A, envelope, both)).rejects.toThrow("notification queue is full")
  expect(outboxOf(deps, TENANT_A)).toHaveLength(MAX_RECORDS - 1)
  expect(await emit(deps, TENANT_A, envelope, { ...both, channelIds: [channelId] })).toBe(1)
  await expect(emit(deps, TENANT_A, envelope, both)).rejects.toThrow("notification queue is full")
  expect(outboxOf(deps, TENANT_A).filter(e => e.state === "pending")).toHaveLength(MAX_RECORDS)
})

const watermark = "2026-09-30T08:00:00.000Z"
const auditWindow: Parameters<typeof readAudit>[2] = {
  baseline: { id: "backup-2026-09-30-080000", timestamp: watermark, trigger: "scheduled", status: "Success" },
  comparison: { id: "backup-2026-09-30-120000", timestamp: "2026-09-30T12:00:00Z", trigger: "scheduled", status: "Success" },
  drifts: [],
}
const next = "https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=2"
const event = {
  id: "new", activity: "Update", activityResult: "Success", activityDateTime: "2026-09-30T11:50:00Z",
  resources: [{ displayName: "Pilot" }],
}
const firstPage = { value: [event], "@odata.nextLink": next }

it("keeps the previous audit watermark on unreadable HTTP 200 and fetches both pages on retry", async () => {
  let page = 0
  const graph = graphCaller("mock", async () => {
    if (++page === 1 || page === 3) return Response.json(firstPage)
    if (page === 2) return new Response("truncated", { status: 200 })
    return Response.json({ value: [{ ...event, id: "older", activityDateTime: "2026-09-30T09:10:00Z" }] })
  })
  const deps = fakeDeps({ graph: () => graph })
  saveAuditWatch(deps, TENANT_A, { enabled: true, watermark }, { actor: null, reason: "test" })
  expect((await pollAuditWatch(deps, TENANT_A)).error).toContain("unreadable audit page")
  expect(auditWatchOf(deps, TENANT_A)).toMatchObject({ watermark, recent: [], continuation: null, lastError: expect.any(String) })
  expect(await pollAuditWatch(deps, TENANT_A)).toMatchObject({ changes: 2, error: null })
  expect(auditWatchOf(deps, TENANT_A)).toMatchObject({ watermark: "2026-09-30T11:50:00.000Z", lastError: null })
  expect(page).toBe(4)
})

it.each([
  ["a missing collection", {}],
  ["an unreadable event", { value: [null] }],
  ["a missing event time", { value: [{ id: "bad" }] }],
  ["an empty continuation", { value: [], "@odata.nextLink": "" }],
  ["a missing cursor", { value: [], "@odata.nextLink": next.split("?")[0] }],
  ["an empty cursor", { value: [], "@odata.nextLink": next.slice(0, -1) }],
  ["a malformed continuation", { value: [], "@odata.nextLink": false }],
  ["a repeated page", { value: [], "@odata.nextLink": next }],
  ["a different collection", { value: [], "@odata.nextLink": next.replace("deviceManagement/auditEvents", "auditLogs/directoryAudits") }],
  ["a different host", { value: [], "@odata.nextLink": next.replace("graph.microsoft.com", "example.test") }],
  ["a fragment", { value: [], "@odata.nextLink": next + "#fragment" }],
] as const)("flags %s in both consumers and keeps the events already read in the report", async (_, badPage) => {
  let calls = 0
  const graph = graphCaller("mock", async () => Response.json(++calls % 2 ? firstPage : badPage))
  const deps = fakeDeps({ graph: () => graph })
  saveAuditWatch(deps, TENANT_A, { enabled: true, watermark }, { actor: null, reason: "test" })
  expect((await pollAuditWatch(deps, TENANT_A)).error).toBeTruthy()
  expect(auditWatchOf(deps, TENANT_A)?.watermark).toBe(watermark)
  expect(await readAudit(deps, TENANT_A, auditWindow)).toMatchObject({ incomplete: true, changes: [{ auditId: "new" }] })
  expect(calls).toBe(4)
})

it.each([
  "deviceManagement/auditEvents?$skiptoken=2&$filter=wrong",
  "deviceManagement/auditEvents?$skiptoken=2#fragment",
  "auditLogs/directoryAudits?$skiptoken=2",
])("restarts at the previous audit window for an invalid saved page %s", async continuation => {
  const paths: string[] = []
  const graph = graphCaller("mock", async input => {
    paths.push(decodeURIComponent(String(input)))
    return Response.json({ value: [event] })
  })
  const deps = fakeDeps({ graph: () => graph })
  saveAuditWatch(deps, TENANT_A, { enabled: true, watermark, continuation }, { actor: null, reason: "test" })
  expect(await pollAuditWatch(deps, TENANT_A)).toMatchObject({ changes: 1, error: null })
  expect(paths).toEqual([expect.stringContaining("activityDateTime gt 2026-09-30T07:30:00.000Z")])
  expect(paths[0]).not.toContain("$skiptoken")
  expect(auditWatchOf(deps, TENANT_A)?.continuation).toBeNull()
})

it("keeps a valid event on the report page whose continuation cannot be read", async () => {
  const graph = graphCaller("mock", async () => Response.json({ ...firstPage, "@odata.nextLink": null }))
  const deps = fakeDeps({ graph: () => graph })
  expect(await readAudit(deps, TENANT_A, auditWindow)).toMatchObject({ incomplete: true, changes: [{ auditId: "new" }] })
})
