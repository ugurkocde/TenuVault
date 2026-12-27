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
      auditPending: count, auditLatest: time } as ManagedStatus }
  })
  const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw Error() },
    serviceStatus: id => client.auditStatus(id, null), serviceCopy: () => time })
  const read = async () => auditCoverage([], await sink.coverage(tenant, true))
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
    facts.observe(tenant, { auditInstance: "b", auditPending: 0, auditLatest: "2025-01-01" })
    const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw Error() },
      serviceStatus: async () => ({ auditPending: 0 }), serviceCopy: () => copy })
    const block = auditCoverage([], await sink.coverage(tenant, true))
    const copied = copy === "2025-02-01"
    expect(block.service).toEqual({ connected: true, readable: true, firstSeen: expect.any(String), confirmed: expect.any(String),
      waiting: 0, newestEntry: "2025-01-01", lastCopy: copied ? copy : null })
    expect(block.knownGaps).toMatchObject([{ source: "service", count: 3 }])
    expect(auditActions(block)).toEqual(copied ? ["accept"] : ["copy", "accept"])
  }
})
