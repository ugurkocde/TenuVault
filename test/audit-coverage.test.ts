import { expect, it } from "vitest"
import { auditCompleteness, summarizeSources } from "../src/main/api/audit-completeness"
import { auditExportCSV, auditExportJSON } from "../src/portal/lib/audit/export"
import { auditSources, type AuditSources } from "../src/shared/audit-coverage"

const tenantId = "11111111-1111-1111-1111-111111111111"
const day = 86400000
const now = Date.parse("2026-09-24T12:00:00Z")
const iso = (offset: number) => new Date(now + offset * day).toISOString()
const meta = { tenantId, exportedAt: iso(0), pendingCount: 0, filter: { startDate: new Date(iso(-7)), endDate: new Date(iso(1)) } }

it.each(["before", "overlap", "after", "running"])("checks every source, state and output for %s", period => {
  const filter = { startDate: new Date(iso(period === "before" ? -8 : period === "after" ? -1 : -4)),
    endDate: new Date(iso(period === "before" ? -5 : period === "running" ? 1 : 0)) }
  for (const key of auditSources) for (const state of ["notUsed", "complete", "unknown", "gap"] as const) {
    const sources = Object.fromEntries(auditSources.map(source => [source, { state: "notUsed" }])) as AuditSources
    sources[key] = { state, count: 2, first: iso(-3), last: iso(-2) }
    const gap = ["unknown", "gap"].includes(state) && ["overlap", "running"].includes(period)
    for (const output of ["page", "mcp", "json", "csv", "pdf"] as const) {
      const result = summarizeSources(sources, { ...meta, filter }, output)
      expect(result.gaps, [key, state, period, output].join("/")).toBe(gap)
      expect(result.completeness.includes("may be incomplete")).toBe(gap)
    }
  }
})

it.each([51, 52, 500])("keeps healthy Azure paging separate from gaps (%i)", count => {
  const data = { ...meta, partialRead: count > 50 }
  expect(auditCompleteness([], data, "page").gaps).toBe(false)
  expect(auditCompleteness([], data, "mcp").completeness).toContain("Only part")
  expect(auditCompleteness([], data, "page").moreEntries).toBe(true)
})
it("keeps healthy local, cloud, recent service copies and confirmed empty retired queues quiet", () => {
  for (const setup of [{}, { cloud: { auditPending: 0 } }, { serviceCopiedAt: iso(-1 / 24), servicePending: 0 },
    { servicePending: null, serviceUse: { first: iso(-3), last: iso(-2), confirmed: iso(-2), count: 0, connected: false } }]) {
    expect(auditCompleteness([], { ...meta, ...setup }, "page").gaps).toBe(false)
  }
})
it.each(["auditPending", "auditOlderPending", "auditOlderUnchecked", "auditScanIncomplete", "auditReceiptFailed", "auditStatusUnavailable"])("checks cloud %s and clears it after a healthy read", key => {
  const data = { ...meta, cloud: { auditPending: 0, [key]: key.endsWith("Pending") ? 1 : true } }
  expect(auditCompleteness([], data).gaps).toBe(true)
  expect(auditCompleteness([], { ...meta, cloud: null }).sources.cloudQueue.state).toBe("unknown")
  expect(auditCompleteness([], { ...meta, cloud: { auditPending: 0 } }).gaps).toBe(false)
})
it("keeps accepted service gaps in exports only for the affected period", () => {
  const data = { ...meta, servicePending: null, serviceUse: { first: iso(-3), last: iso(-2), connected: false, retired: true } }
  expect(auditCompleteness([], data, "page").gaps).toBe(false)
  for (const text of [auditExportJSON([], data), auditExportCSV([], data)]) expect(text).toContain("This export may be incomplete")
  expect(auditCompleteness([], { ...data, filter: { startDate: new Date(iso(-1)) } }).gaps).toBe(false)
})
it("warns for newer service entries and stale copies and clears after copying", () => {
  for (const data of [{ serviceCopiedAt: iso(-2) }, { serviceCopiedAt: iso(-0.2), serviceLatest: iso(-0.1) }]) {
    expect(auditCompleteness([], { ...meta, ...data }).gaps).toBe(true)
    expect(auditCompleteness([], { ...meta, ...data, serviceCopiedAt: iso(0) }).gaps).toBe(false)
  }
})

it("limits unknown service queue state to time since the last confirmation", () => {
  const data = { ...meta, servicePending: null, serviceUse: { first: iso(-6), last: iso(-2), confirmed: iso(-4), count: 0, connected: false } }
  expect(auditCompleteness([], { ...data, filter: { endDate: new Date(iso(-5)) } }).gaps).toBe(false)
  expect(auditCompleteness([], data).gaps).toBe(true)
  expect(auditCompleteness([], { ...data, filter: { startDate: new Date(iso(-1)) } }).gaps).toBe(false)
})

it("limits cloud receipt failures to the run date and does not hide older pending receipts", () => {
  const data = { ...meta, cloud: { auditPending: 0, lastRunAt: iso(-12), auditReceiptFailed: true } }
  expect(auditCompleteness([], data).gaps).toBe(false)
  expect(auditCompleteness([], { ...data, cloud: { ...data.cloud, lastRunAt: iso(-1), auditOlderPending: 2 } }).gaps).toBe(true)
})
