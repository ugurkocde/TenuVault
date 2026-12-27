import { expect, it } from "vitest"
import { AuditSink } from "../src/main/api/audit-sink"
import { auditCoverage, saveCloudLink } from "../src/main/api/audit-coverage"
import { auditActions } from "../src/shared/audit-coverage"
import { memoryStore } from "./helpers"
import { auditExportJSON, auditExportCSV } from "../src/portal/lib/audit/export"
import { setAuditOutboxStore } from "../src/portal/lib/audit/outbox"

const tenant = "11111111-1111-1111-1111-111111111111"
const time = "2026-09-10T00:00:00.000Z"
const later = "2026-09-11T00:00:00.000Z"
const base = { desktopWaiting: 0, unassignedExcluded: 0, incompleteDetails: 0, unreadableFiles: 0, knownGaps: [],
  notice: "TenuVault lists what it knows about missing entries. It does not certify that this export is complete." }
function setup() {
  const store = memoryStore()
  setAuditOutboxStore(store)
  let pending = 0
  const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw Error() },
    actor: () => ({ id: "operator", name: "Alex", email: "" }) })
  const read = async () => auditCoverage([], await sink.coverage(tenant, true, async () => ({ auditPending: pending })))
  return { store, sink, read, waiting: (n: number) => pending = n }
}
it("keeps all gaps and current backlog in past exports, even after acceptance", async () => {
  const { sink, read, store, waiting } = setup()
  expect(await read()).toEqual(base)
  sink.markFailure(tenant)
  store.set("renderer.tenuvault_cloud_backup_" + tenant, JSON.stringify({ tenantId: tenant, linked: true, storageAccount: "shared" }))
  waiting(3)
  const facts = await read()
  expect(auditActions(facts)).toEqual(["cloud", "accept"])
  const meta = { ...await sink.coverage(tenant, true, async () => ({ auditPending: 3 })), tenantId: tenant, exportedAt: later, filter: { endDate: new Date(0) } }
  const block = JSON.parse(auditExportJSON([], meta)).Coverage
  expect(block).toEqual({ ...base, cloud: { linked: true, confirmed: expect.any(String), waiting: 3, readable: true }, knownGaps: facts.knownGaps })
  expect(auditExportCSV([], meta)).toContain(JSON.stringify(block).replaceAll('"', '""'))
  waiting(0)
  expect(auditActions(await read())).toEqual(["accept"])
  sink.accept(tenant, [facts.knownGaps[0]!.id])
  const accepted = await sink.coverage(tenant, true, async () => ({ auditPending: 0 }))
  expect(auditActions(auditCoverage([], accepted))).toEqual([])
  expect(JSON.parse(auditExportJSON([], { ...meta, ...accepted })).Coverage.knownGaps).toEqual([
    { ...facts.knownGaps[0], accepted: { by: "Alex", at: expect.any(String) } }])
  sink.markFailure(tenant)
  expect((await read()).knownGaps).toHaveLength(2)
})
it("retains three waiting on unlink and never labels it a live queue", async () => {
  const { store, read, waiting } = setup()
  const key = "renderer.tenuvault_cloud_backup_" + tenant
  store.set(key, JSON.stringify({ tenantId: tenant, linked: true, storageAccount: "shared" }))
  waiting(3)
  const cloud = (await read()).cloud!
  store.delete(key)
  const result = await read()
  expect(result).toEqual({ ...base, cloud: { ...cloud, linked: false, readable: false }, knownGaps: [
    { id: expect.any(String), source: "cloud", count: 3, noticed: expect.any(String), range: null }] })
  expect(auditActions(result)).toEqual(["accept"])
  expect(await read()).toEqual(result)
})
it("uses the current profile copy, ignores future dates and never expires a copy by age", () => {
  const service = { firstSeen: time, confirmed: later, waiting: 0, connected: true, readable: true, newestEntry: time, lastCopy: time }
  const actions = (lastCopy: string | null, newestEntry = time) => auditActions({ ...base, service: { ...service, lastCopy, newestEntry } })
  expect(actions(time)).toEqual([])
  expect(actions(null)).toEqual(["copy"])
  expect(actions(time, later)).toEqual(["copy"])
  expect(actions(later, later)).toEqual([])
  expect(auditActions({ ...base, service: { ...service, connected: false } })).toEqual([])
})
it("ignores an unreadable fact record", async () => {
  const { store, read } = setup()
  store.set("audit.cloudQueue." + tenant, "{")
  expect(await read()).toEqual(base)
})

it("remembers a cloud link replaced between reads and reports a first run as unknown", async () => {
  const { store, sink } = setup()
  const key = "renderer.tenuvault_cloud_backup_" + tenant
  const link = (storageAccount: string) => saveCloudLink(store, key, JSON.stringify({ tenantId: tenant, linked: true, storageAccount }))
  link("one")
  const read = async () => auditCoverage([], await sink.coverage(tenant, false))
  const first = await read()
  expect(first).toEqual({ ...base, cloud: { linked: true, readable: false, confirmed: null, waiting: null } })
  expect(auditActions(first)).toEqual([])
  await sink.coverage(tenant, false, async () => ({ auditPending: 3 }))
  link("two")
  const next = await read()
  expect(next).toEqual({ ...first, knownGaps: [{ id: expect.any(String), source: "cloud", count: 3, noticed: expect.any(String), range: null }] })
  expect(auditActions(next)).toEqual(["accept"])
})
it("preserves every quarantined desktop queue and shows unattributed damage to each tenant", async () => {
  const { store, sink } = setup()
  for (const raw of ["{one", "{two"]) {
    store.set("audit.pending-events", raw)
    await sink.retry()
  }
  expect(store.keys().filter(key => key.includes(".quarantine.")).map(key => store.get(key))).toEqual(["{one", "{two"])
  for (const id of [tenant, "22222222-2222-2222-2222-222222222222"]) {
    const block = auditCoverage([], await sink.coverage(id, true))
    expect(block).toEqual({ ...base, knownGaps: [1, 2].map(() => ({
      id: expect.any(String), source: "device", count: null, noticed: expect.any(String), range: null })) })
    expect(auditActions(block)).toEqual(["accept"])
    sink.accept(id, block.knownGaps.map(row => row.id))
    expect(auditActions(auditCoverage([], await sink.coverage(id, true)))).toEqual([])
  }
})

it("imports earlier recording ranges once and keeps them after the profile restarts", async () => {
  const { store, read } = setup()
  store.set("audit.failure.desktop." + tenant, JSON.stringify([{ first: time, last: later, count: 2 }]))
  const block = await read()
  expect(block).toEqual({ ...base, knownGaps: [{ id: expect.any(String), source: "desktop", count: 2, noticed: time, range: { first: time, last: later } }] })
  const restart = new AuditSink({ store: { ...store }, bind: () => undefined, transport: async () => { throw Error() } })
  expect(auditCoverage([], await restart.coverage(tenant, false))).toEqual(block)
})
