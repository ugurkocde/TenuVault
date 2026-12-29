import { auditFacts, auditCoverage } from "../src/main/api/audit-coverage"
import { auditActions } from "../src/shared/audit-coverage"
import { AuditSink } from "../src/main/api/audit-sink"
import { randomUUID } from "node:crypto"
import { it, expect, vi } from "vitest"
import { ManagedConnections, managedKey, serviceFailure } from "../src/main/managed-backup/client"
import { MANAGED_PROTOCOL, MANAGED_SCHEMA, type ManagedStatus } from "../src/shared/managed-backup"
import { memoryStore } from "./helpers"

const tenant = randomUUID()
it.each([3, 4])("disconnects only on a definitive service refusal (%s)", async code => {
  const store = memoryStore()
  store.set(managedKey(tenant), "yes")
  let failure = 1
  const client = new ManagedConnections(store, "", "1", async () => { throw serviceFailure(failure) })
  await expect(client.connectedStatus(tenant, null)).rejects.toThrow("Cannot reach")
  expect(store.get(managedKey(tenant))).toBe("yes")
  failure = code
  expect(await client.connectedStatus(tenant, null)).toBeUndefined()
  expect(store.get(managedKey(tenant))).toBeNull()
})

it("keeps cleanup suspended for incompatible services until an explicit disconnect", async () => {
  const store = memoryStore()
  store.set(managedKey(tenant), "yes")
  const status = { revision: 1 } as ManagedStatus
  const client = new ManagedConnections(store, "", "2", async () => ({ status }))
  await expect(client.connectedStatus(tenant, null)).rejects.toThrow("Incompatible")
  Object.assign(status, { serviceVersion: "1", protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA })
  expect(await client.connectedStatus(tenant, null)).toMatchObject({ desktopVersion: "2", serviceVersion: "1" })
  client.disconnect(tenant.toUpperCase())
  expect(await client.connectedStatus(tenant, null)).toBeUndefined()
})

it("attaches the shared flag only to the matching onboarding transaction", () => {
  const store = memoryStore()
  const client = new ManagedConnections(store, "", "1")
  const registration = randomUUID()
  client.preview(tenant, registration, "shared")
  expect(store.get(managedKey(tenant))).toBeNull()
  expect(client.enrollment(tenant, registration, "unrelated")).toEqual({})
  expect(client.enrollment(randomUUID(), registration, "shared")).toEqual({})
  expect(client.enrollment(tenant, randomUUID(), "shared")).toEqual({})
  expect(client.enrollment(tenant, registration, "shared")).toEqual({ [managedKey(tenant)]: "yes" })
  client.disconnect(tenant)
  expect(client.enrollment(tenant, registration, "shared")).toEqual({})
})

it("retries a busy read once without replaying a write or retrying access refusals", async () => {
  const calls: string[] = []
  const client = new ManagedConnections(memoryStore(), "", "1", async (_, _tenant, request) => {
    calls.push(request.action)
    if (calls.length === 1 || request.action === "saved") throw serviceFailure(1)
    if (calls.length > 3) throw serviceFailure(4)
    return { status: { revision: 1, serviceVersion: "1", protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA } as ManagedStatus }
  })
  await expect(client.request(tenant, { action: "saved" }, null)).rejects.toThrow("Cannot reach")
  await expect(client.request(tenant, { action: "read" }, null)).rejects.toThrow("Access denied")
  expect(calls).toEqual(["read", "read", "saved", "read"])
})

it("reports long pipe contention as busy and permits a later read without disconnecting", async () => {
  vi.useFakeTimers()
  try {
    const store = memoryStore()
    store.set(managedKey(tenant), "yes")
    const release = Date.now() + 20_000
    const send = vi.fn(async () => {
      if (Date.now() < release) {
        await new Promise(resolve => setTimeout(resolve, 5000))
        throw serviceFailure(5)
      }
      return { status: { revision: 1, serviceVersion: "1", protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA } as ManagedStatus }
    })
    const client = new ManagedConnections(store, "", "1", send)
    const result = expect(client.connectedStatus(tenant, null)).rejects.toThrow("busy with another request")
    await vi.advanceTimersByTimeAsync(10_350)
    await result
    expect(send).toHaveBeenCalledTimes(2)
    expect(store.get(managedKey(tenant))).toBe("yes")
    await vi.advanceTimersByTimeAsync(9650)
    expect(await client.connectedStatus(tenant, null)).toMatchObject({ revision: 1 })
    expect(serviceFailure(1).message).toContain("Cannot reach")
  } finally { vi.useRealTimers() }
})

it("shares one audit status read and returns unknown after three seconds", async () => {
  vi.useFakeTimers()
  try {
    const store = memoryStore()
    store.set(managedKey(tenant), "yes")
    const send = vi.fn(() => new Promise<never>(() => {}))
    const client = new ManagedConnections(store, "", "1", send)
    const reads = [client.auditStatus(tenant, null), client.auditStatus(tenant, null)]
    await vi.advanceTimersByTimeAsync(3000)
    expect(await Promise.all(reads)).toEqual([null, null])
    expect(send).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it.each([[3, 0], [3, 3], [4, 0]] as const)("disconnect %i after a full copy with %i waiting", async (code, count) => {
  const store = memoryStore()
  store.set(managedKey(tenant), "yes")
  const time = "2025-01-01T00:00:00.000Z"
  let online = true
  const client = new ManagedConnections(store, "", "1", async () => {
    if (!online) throw serviceFailure(code)
    return { status: { revision: 1, serviceVersion: "1", protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA,
      account: "tvlocal-" + tenant, auditPending: count, auditLatest: time } as ManagedStatus }
  })
  const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw Error() },
    serviceStatus: id => client.auditStatus(id, null), serviceCopy: () => time })
  const read = async () => auditCoverage([], await sink.coverage(tenant, "tvlocal-" + tenant))
  const before = await read()
  expect(auditActions(before)).toEqual(count ? ["recover"] : [])
  online = false
  const after = await read()
  const lost = code === 4 || count > 0
  expect(after).toEqual({ ...before, service: { ...before.service, connected: false, readable: false },
    knownGaps: lost ? [{ source: "service", count: code === 4 ? null : count, range: null, noticed: expect.any(String), id: expect.any(String) }] : [] })
  expect(auditActions(after)).toEqual(lost ? ["accept"] : [])
  expect(await read()).toEqual(after)
})

it("detects a replacement and keeps each operator's copy separate", async () => {
  for (const copy of ["2025-02-01", "2099-01-01", null]) {
    const store = memoryStore()
    const facts = auditFacts(store)
    facts.observe(tenant, { auditInstance: "a", auditPending: 3 })
    facts.observe(tenant, { account: "tvlocal-" + tenant, auditInstance: "b", auditPending: 0, auditLatest: "2025-01-01" })
    const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw Error() },
      serviceStatus: async () => ({ auditPending: 0 }), serviceCopy: () => copy })
    const block = auditCoverage([], await sink.coverage(tenant, "tvlocal-" + tenant))
    const copied = copy === "2025-02-01"
    expect(block.service).toEqual({ connected: true, readable: true, firstSeen: expect.any(String), confirmed: expect.any(String),
      storage: "tvlocal-" + tenant, storageDiffers: false, waiting: 0, lastDelivered: "2025-01-01", lastCopy: copied ? copy : null })
    expect(block.knownGaps).toMatchObject([{ source: "service", count: 3 }])
    expect(auditActions(block)).toEqual(copied ? ["accept"] : ["copy", "accept"])
  }
})

it.each([["azure", "tvlocal-" + tenant, false], ["tvlocal-" + tenant, "azure", false],
  ["tvlocal-" + tenant, "tvlocal-" + tenant, true], ["azure", "other", false]] as const)(
  "uses service storage %s with profile %s for the copy action", async (account, profile, copy) => {
    const store = memoryStore()
    auditFacts(store).observe(tenant, { account, auditPending: 0 })
    const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw Error() },
      serviceStatus: async () => ({ account, auditPending: 0 }) })
    const block = auditCoverage([], await sink.coverage(tenant, profile))
    expect(block.service).toMatchObject({ storage: account, storageDiffers: account !== profile })
    expect(block.service?.lastCopy).toBe(account.startsWith("tvlocal-") ? null : undefined)
    expect(auditActions(block)).toEqual(copy ? ["copy"] : [])
  })

it("records uncopied local delivery on service replacement even with an empty queue", () => {
  const facts = auditFacts(memoryStore())
  const account = "tvlocal-" + tenant
  facts.observe(tenant, { account, auditInstance: "a", auditLatest: "2026-01-02", auditPending: 0 })
  facts.observe(tenant, { account, auditInstance: "b", auditPending: 0 }, "2026-01-01")
  expect(facts.gaps(tenant)).toMatchObject([{ source: "service", count: null }])
})

it("marks prior use on upgrade and stops showing accepted service damage in settings", async () => {
  const store = memoryStore()
  store.set(managedKey(tenant), "yes")
  const time = "2026-01-02T00:00:00Z"
  const client = new ManagedConnections(store, "", "1", async () => ({ status: {
    account: "store", revision: 1, serviceVersion: "1", protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA,
    auditPending: 0, auditFailure: { source: "windows-service", count: 2, first: time, last: time },
    auditGaps: [{ source: "device", count: null, id: "damage", noticed: time, range: null }],
  } as ManagedStatus }))
  const facts = auditFacts(store)
  expect((await client.auditStatus(tenant, null))?.auditFailure?.count).toBe(2)
  expect(facts.service(tenant)?.inUseBefore).toBe(true)
  facts.accept(tenant, facts.gaps(tenant), "Alex")
  const next = await client.auditStatus(tenant, null)
  expect(next?.auditFailure).toBeUndefined()
  expect(next?.auditGaps).toEqual([])
  expect(facts.gaps(tenant)).toHaveLength(2)
})

it("ignores cancelled joins and observes the first committed service connection", async () => {
  const store = memoryStore()
  const status = { revision: 1, serviceVersion: "1", protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA,
    auditPending: 2 } as ManagedStatus
  const client = new ManagedConnections(store, "", "1", async () => ({ status }))
  const facts = auditFacts(store)
  await client.request(tenant, { action: "read" }, null)
  client.preview(tenant, randomUUID(), "cancelled")
  expect(facts.service(tenant)).toBeUndefined()
  const response = await client.request(tenant, { action: "read" }, null)
  client.connect(tenant, response.status)
  expect(store.get(managedKey(tenant))).toBe("yes")
  expect(facts.service(tenant)).toMatchObject({ connected: true, waiting: 2 })
  expect(facts.service(tenant)?.inUseBefore).toBeUndefined()
  client.disconnect(tenant)
  await client.request(tenant, { action: "read" }, null)
  expect(facts.service(tenant)?.connected).toBe(false)
})

it("quarantines permanent desktop rejections, records the gap and retries transient failures without blocking later events", async () => {
  const { submitDesktopAudit } = await import("../src/main/managed-backup/client")
  const { pendingEvents, queueEvent, setAuditOutboxStore } = await import("../src/portal/lib/audit/outbox")
  const { AuditEventType, AuditResult, AuditSeverity } = await import("../src/portal/lib/audit/types")
  const store = memoryStore()
  setAuditOutboxStore(store)
  try {
    const account = "example", gap = vi.fn()
    for (const id of ["invalid", "unavailable", "ok"]) queueEvent(account, {
      id, timestamp: new Date().toISOString(), action: "Complete backup", eventType: AuditEventType.BACKUP_COMPLETED,
      result: AuditResult.SUCCESS, severity: AuditSeverity.INFO, user: { tenantId: tenant, id: tenant, name: "Example", email: "" },
      resource: { type: "backup", id: tenant, name: "Complete backup" }, context: { ipAddress: "", userAgent: "" },
    })
    const sink = new AuditSink({ store, bind: () => undefined, transport: async () => ({
      deliver: item => submitDesktopAudit(account, item, async () => {
        if (item.id !== "ok") throw Object.assign(new Error(), { code: item.id })
      }, gap),
    }) })
    await sink.retry()
    await sink.retry()
    expect(gap).toHaveBeenCalledOnce()
    expect(pendingEvents(account).map(item => item.id)).toEqual(["unavailable"])
    const key = store.keys().find(key => key.includes(".quarantine."))!
    expect(JSON.parse(store.get(key)!)).toMatchObject({ account, rejected: { id: "invalid" } })
  } finally { setAuditOutboxStore() }
})

it.skipIf(process.platform === "win32")("reopens a helper that exits 5 and polls the same continuation", async () => {
  const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { tmpdir } = await import("node:os")
  const { historySession } = await import("../src/main/managed-backup/client")
  const { HistoryReader } = await import("../src/main/managed-backup/history")
  const dir = mkdtempSync(join(tmpdir(), "history-session-"))
  try {
    const program = join(dir, "helper")
    writeFileSync(program, `#!/usr/bin/env node
const fs = require("node:fs")
const path = __filename + ".log"
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const query = JSON.parse(line).request.query
  fs.appendFileSync(path, (query.continuation || "start") + "\\n")
  if (fs.readFileSync(path, "utf8").split("\\n").length === 3) process.exit(5)
  console.log(JSON.stringify({ status: { revision: 1, mode: "roles", rights: { status: ["intune"] }, protocolVersion: 2, schemaVersion: 3, serviceVersion: "1" },
    page: query.continuation ? { entries: [] } : { continuation: "poll" } }))
  if (query.continuation) process.exit(0)
})
`, { mode: 0o700 })
    const reader = new HistoryReader(historySession(program, tenant))
    expect((await reader.list("intune-backups", new URLSearchParams())).ok).toBe(true)
    expect(readFileSync(program + ".log", "utf8")).toBe("start\npoll\npoll\n")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
