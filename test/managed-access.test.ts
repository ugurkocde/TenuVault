import { backupAudit } from "../src/main/backup/audit"
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { assignableSid, can, effectiveRights, entraObjectId, entraSid, normalizeAssignments, ROLES, WORKLOADS,
  workloadsForFolder, workloadsForSelection, type Assignment, type HistoryPage, type Permission, type Role } from "../src/shared/managed-access"
import { compatibleService, type ManagedAction, type ManagedStatus, type SharedDraft } from "../src/shared/managed-backup"
import { BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants"
import { startWorker } from "../src/main/managed-backup/worker"
import { SharedPolicies } from "../src/main/managed-backup/policy"
import { historyBroker } from "../src/main/managed-backup/broker"
import { serviceNotifications } from "../src/main/managed-backup/notifications"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { AuditEventType, AuditSeverity, AuditResult } from "../src/portal/lib/audit/types"
import { SERVICE_REDACTED as REDACTED } from "../src/shared/redaction"

// The worker commits every step to disk, which can exceed the default limit on a busy machine.
vi.setConfig({ testTimeout: 30_000 })

const tenant = randomUUID(), actor = "S-1-5-21-1-2-3-1004", admin = "S-1-5-32-544"
const viewer = entraSid(randomUUID()), operator = entraSid(randomUUID()), auditor = entraSid(randomUUID())
const base: Assignment = { sid: admin, role: "administrator", workloads: WORKLOADS }
const assignments: Assignment[] = [base, { sid: viewer, role: "viewer", workloads: ["intune"] },
  { sid: operator, role: "backupOperator", workloads: ["intune"] }, { sid: auditor, role: "auditor", workloads: WORKLOADS }]
const policy: SharedDraft = { schedule: { tenantId: tenant, enabled: false, frequency: "daily", time: "02:00", timeZone: "UTC" },
  scope: { excluded: [] }, secondaryId: null, retentionDays: 30 }
const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const iat = Math.floor(Date.now() / 1000)
const body = Buffer.from(JSON.stringify({ v: 2, tenantId: tenant, plan: "pro", status: "granted", iat, exp: iat + 3600 })).toString("base64url")
const token = body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url")
const keys = [publicKey.export({ type: "spki", format: "pem" }).toString()]

it("round trips Windows GUID byte order and rejects broad, malformed and oversized SIDs", () => {
  const id = "00112233-4455-6677-8899-aabbccddeeff"
  const sid = "S-1-12-1-1122867-1719092309-3148519816-4293844428"
  expect(entraSid(id)).toBe(sid)
  expect(entraObjectId(sid)).toBe(id)
  for (const value of [admin, actor, sid, "S-1-5-21-1-2-3-1000"]) expect(assignableSid(value)).toBe(true)
  for (const value of ["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-21-1-2-3-513", "S-1-5-21-1-2-3-999",
    "S-1-5-21-1-2-3-01000", "S-1-12-1-1-2-3-4294967296", "S-1-12-1-0-0-0-0", actor + "\n"]) {
    expect(() => normalizeAssignments([{ ...base, sid: value }])).toThrow()
  }
  for (const invalid of [{ role: "toString" }, { workloads: [] }, { workloads: ["conditionalAccess"] }, { sensitive: ["restore"] }, { secret: token }]) {
    expect(() => normalizeAssignments([{ ...base, ...invalid }])).toThrow()
  }
})

const grants: Record<Role, Permission[]> = {
  viewer: ["history.read"], backupOperator: ["backup.run", "schedule.edit"], restoreOperator: ["history.read", "restore"],
  auditor: ["audit.read"], administrator: ["config.edit", "schedule.edit", "audit.read", "access.manage", "recovery.key"],
}
it.each(ROLES)("limits %s to explicit permissions and workloads", role => {
  for (const workload of WORKLOADS) {
    const rights = effectiveRights([{ sid: actor, role, workloads: [workload] }], [actor])
    for (const permission of new Set<Permission>(["raw.export", ...Object.values(grants).flat()])) {
      expect(can(rights, permission, [workload])).toBe(grants[role].includes(permission))
      expect(can(rights, permission, WORKLOADS)).toBe(false)
    }
    expect(can(rights, "history.list")).toBe(true)
    expect(can(rights, "status")).toBe(true)
  }
})
it("unions matching groups per permission and treats unknown folders as both workloads", () => {
  const rights = effectiveRights([...assignments, { sid: actor, role: "restoreOperator", workloads: ["entra"], sensitive: ["raw.export"] }], [actor, viewer])
  expect(can(rights, "history.read", workloadsForFolder("Unknown"))).toBe(true)
  expect(can(rights, "restore", workloadsForFolder("DeviceConfigurations"))).toBe(false)
  expect(can(rights, "raw.export", workloadsForFolder("ConditionalAccessPolicies"))).toBe(true)
  expect(can(rights, "raw.export", workloadsForFolder("Unknown"))).toBe(false)
  expect(can(rights, "recovery.key")).toBe(false)
  expect(workloadsForSelection({ services: ["intune", "conditionalAccess", "entra"] })).toEqual(WORKLOADS)
})
it("accepts protocol 1 only for operator schemas", () => {
  const status = { protocolVersion: 1, schemaVersion: 2, serviceVersion: "0.7.0" } as ManagedStatus
  expect(compatibleService(status)).toBe(true)
  expect(compatibleService({ ...status, mode: "roles" })).toBe(false)
  expect(compatibleService({ ...status, schemaVersion: 4 })).toBe(true)
  expect(compatibleService({ ...status, schemaVersion: 5 })).toBe(false)
  expect(compatibleService({ ...status, schemaVersion: 3 })).toBe(false)
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tv-access-")), master = randomBytes(32)
  const deploy = (extra = {}) => writeFileSync(join(root, "deployment.json"), JSON.stringify({ access: { administrator: admin, actor, ...extra } }))
  deploy()
  const start = (mode: "operators" | "roles" = "roles") => startWorker(tenant, root, "1.2.3", keys, master, mode)
  return { root, start, deploy, clean: () => rmSync(root, { force: true, recursive: true }) }
}

it("upgrades only on enable, keeps operators when requested, records one reset and refuses downgrade", async () => {
  const f = fixture()
  const schema = () => {
    const db = new DatabaseSync(join(f.root, "managed.sqlite"))
    try { return db.prepare("PRAGMA user_version").get()?.user_version } finally { db.close() }
  }
  try {
    writeFileSync(join(f.root, "deployment.json"), "{}")
    const legacy = f.start("operators")
    try { expect((await legacy.dispatch(actor, { request: { action: "activity" } })).activity?.entries).toEqual([]) }
    finally { await legacy.stop() }
    expect(schema()).toBe(2)
    f.deploy({ operator })
    const worker = f.start()
    try {
      const current = await worker.dispatch(operator, { request: { action: "access" } })
      expect(current.access?.assignments).toHaveLength(6)
      expect(can(current.status.rights, "raw.export", WORKLOADS)).toBe(true)
    } finally { await worker.stop() }
    expect(schema()).toBe(3)
    expect(() => f.start("operators")).toThrow("Unsupported service database")
    f.deploy({ resetId: randomUUID(), administrator: viewer })
    for (let i = 0; i < 2; i++) {
      const next = f.start()
      try {
        expect((await next.dispatch(viewer, { request: { action: "access" } })).access).toMatchObject({ revision: 2 })
        expect(next.principals()).toContain(operator)
      } finally { await next.stop() }
    }
  } finally { f.clean() }
})

it("returns JSON destination status and service index pages only to configuration editors", async () => {
  const f = fixture()
  const secondary = { kind: "s3", bucket: "example-archive", region: "eu-west-1", prefix: "daily", owner: "123456789012", format: "json" }
  writeFileSync(join(f.root, "deployment.json"), JSON.stringify({ secondary, access: { administrator: admin, actor } }))
  const worker = f.start()
  const send = (group: string, request: ManagedAction) => worker.dispatch(actor, { request, token }, undefined, [group])
  try {
    const members = ROLES.map(role => ({ role, sid: role === "administrator" ? admin : entraSid(randomUUID()), workloads: WORKLOADS }))
    await send(admin, { action: "saveAccess", expected: 1, assignments: members })
    for (const { sid } of members) {
      const { status } = await send(sid, { action: "read" })
      if (sid === admin) {
        expect(status.copies?.location).toEqual(secondary)
        expect((await send(sid, { action: "index" })).index?.destination).toEqual(secondary)
      } else {
        expect(status.copies).toBeUndefined()
        expect(status.destination).toBeUndefined()
        expect(status.secondaryId).toBeNull()
        await expect(send(sid, { action: "index", before: 10 })).rejects.toMatchObject({ code: "denied" })
        await expect(send(sid, { action: "retryCopies" })).rejects.toMatchObject({ code: "denied" })
      }
    }
  } finally { await worker.stop(); f.clean() }
})

it("enforces edits, lockout, expiry, actor stamping and recovery isolation on the worker", async () => {
  const f = fixture()
  writeFileSync(join(f.root, "deployment.json"), JSON.stringify({ secondary: { kind: "folder", root: f.root }, access: { administrator: admin, actor } }))
  const worker = f.start()
  const send = (group: string, request: ManagedAction, proof?: string) => worker.dispatch(actor, { request, token: proof }, undefined, [group])
  const edit = { action: "saveAccess", expected: 1, assignments } as const
  try {
    await expect(send(admin, edit)).rejects.toMatchObject({ code: "entitlement" })
    await send(admin, edit, token)
    await expect(send(admin, edit)).rejects.toMatchObject({ code: "staleAccess" })
    await expect(send(admin, { ...edit, expected: 2, assignments: assignments.slice(1) })).rejects.toMatchObject({ code: "lockout" })
    await expect(send(admin, { action: "unknown" } as unknown as ManagedAction)).rejects.toMatchObject({ code: "denied" })
    await expect(worker.dispatch(actor, { request: { action: "read", groups: [admin] } as ManagedAction })).rejects.toMatchObject({ code: "denied" })
    const save = { action: "save", expected: 0, policy } as const
    await send(admin, save)
    await expect(send(operator, { ...save, expected: 1, policy: { ...policy, retentionDays: 99 } })).rejects.toMatchObject({ code: "denied" })
    await expect(send(operator, { ...save, expected: 1, connection: { clientId: tenant, name: "test" } })).rejects.toMatchObject({ code: "denied" })
    await send(operator, { ...save, expected: 1, policy: { ...policy, schedule: { ...policy.schedule, time: "04:00" } } })
    await expect(send(operator, save)).rejects.toMatchObject({ code: "stalePolicy" })
    await send(admin, { ...save, expected: 2, policy: { ...policy, selection: { services: ["intune", "conditionalAccess"] } } })
    await expect(send(operator, { action: "run" })).rejects.toMatchObject({ code: "denied" })
    await expect(send(operator, { ...save, expected: 3 })).rejects.toMatchObject({ code: "denied" })
    const key = (await send(admin, { action: "recovery" })).file!
    expect(key.startsWith("TVK2.")).toBe(true)
    const channel = { kind: "webhook" as const, url: "https://example.com/private-path", headerName: "X-Auth", headerValue: "shared-secret" }
    const result = await send(admin, { action: "notifications", channels: [channel] })
    expect(result.status.channels).toEqual([{ kind: "webhook", host: "example.com", hasSecret: true, signed: false }])
    const view = await send(viewer, { action: "read" })
    expect(view.status.policy).toBeUndefined()
    expect(view.status.channels).toBeUndefined()
    expect(view.status.auditInstance).toBeUndefined()
    const event = { action: "compare", result: "succeeded", workloads: ["intune"] } as const
    await send(viewer, { action: "audit", event: { ...event, workloads: ["intune"] } })
    await expect(send(viewer, { action: "audit", event: { ...event, workloads: ["intune"], actor: admin } } as ManagedAction)).rejects.toMatchObject({ code: "invalid" })
    for (const group of [viewer, auditor, operator]) {
      for (const action of ["recovery", "saved", "index", "access", "recovery"] as const) {
        await expect(send(group, { action })).rejects.toMatchObject({ code: "denied" })
      }
    }
    const access = (await send(admin, { action: "access" })).access!
    expect(access.lastSeen[viewer]).toBeTruthy()
    expect(access.revision).toBe(2)
    const entries = []
    let before: number | undefined
    do {
      const page = (await send(auditor, { action: "activity", before })).activity!
      entries.push(...page.entries)
      before = page.before
    } while (before)
    expect(entries).toContainEqual(expect.objectContaining({ action: "desktop.compare", actor }))
    const refused = entries.filter(row => row.action === "recovery" && row.result === "refused")
    expect(refused.reduce((sum, row) => sum + row.count, 0)).toBe(6)
    expect(refused.length).toBeLessThan(6)
    expect(refused.every(row => row.detail.revision === undefined)).toBe(true)
    expect(entries.find(row => row.action === "saveAccess" && row.result === "succeeded")?.detail.revision).toBe(access.revision)
    expect(entries.some(row => row.action === "save" && row.result === "failed")).toBe(true)
    expect(entries.find(row => row.action === "saveAccess" && row.result === "succeeded")?.detail.added).toHaveLength(3)
    for (const secret of [key, token, channel.headerValue, channel.url]) {
      expect(JSON.stringify({ result, view, entries })).not.toContain(secret)
      expect(readFileSync(join(f.root, "state.bin")).includes(secret)).toBe(false)
    }
    vi.spyOn(Date, "now").mockReturnValue((iat + 4000) * 1000)
    expect((await send(viewer, { action: "read" })).status.mode).toBe("roles")
    await send(auditor, { action: "activity" })
    await expect(send(admin, { ...save, expected: 3 })).rejects.toMatchObject({ code: "entitlement" })
    await send(admin, { action: "discard", expected: 3, pending: 0 })
    await send(admin, { ...edit, expected: 2, assignments: [base] })
    await expect(send(viewer, { action: "read" })).rejects.toMatchObject({ code: "denied" })
    await expect(send(admin, { ...edit, expected: 3 })).rejects.toMatchObject({ code: "entitlement" })
  } finally { vi.restoreAllMocks(); await worker.stop(); f.clean() }
})

it("uses one active claim for manual and scheduled jobs, including retries and ambiguous commits", () => {
  const db = new DatabaseSync(":memory:")
  let now = Date.parse("2026-01-01T01:00Z")
  const policies = new SharedPolicies(db, { authorize: () => actor, enrolled: () => true, plan: () => "pro" }, () => now)
  try {
    policies.save(tenant, 0, policy)
    const manual = policies.claim(tenant, new Date(now), true)!
    expect(policies.claim(tenant, new Date(now), true)).toBeNull()
    const pending = { job: "test", account: "storage", folder: "backup-2026-01-01-010000" }
    policies.finish(tenant, manual.token, { status: "Failed", message: "" }, pending)
    expect(policies.claim(tenant, new Date(now))).toBeNull()
    now += 900000
    const retry = policies.claim(tenant, new Date(now))!
    expect(retry).toMatchObject({ slot: manual.slot, pending })
    policies.finish(tenant, retry.token, { status: "Completed", message: "", reconciliationOnly: true })
    policies.save(tenant, 1, { ...policy, schedule: { ...policy.schedule, enabled: true } })
    now += 3600000
    const scheduled = policies.claim(tenant, new Date(now))!
    expect(policies.claim(tenant, new Date(now), true)).toBeNull()
    policies.finish(tenant, scheduled.token, { status: "Completed", message: "" })
    expect(policies.claim(tenant, new Date(now), true)).toBeTruthy()
  } finally { db.close() }
})

function unpack(page: HistoryPage) {
  if (!("data" in page)) throw new Error("Missing file")
  return JSON.parse(Buffer.from(page.data, "base64").toString())
}

it("brokers encrypted local backups with tenant, container, inventory, secret and digest checks", async () => {
  const f = fixture(), account = localStorageAccountName(tenant)
  const store = new LocalBlobStore(join(f.root, "Backups"), [randomBytes(32)])
  const broker = historyBroker(tenant, account, async (input, init) => handleLocalBlobRequest(store, new Request(input, init)), async () => "")
  const folder = "backup-2026-12-15-010000", container = BACKUP_CONTAINER
  const path = "DeviceConfigurations/one.json", other = "ConditionalAccessPolicies/other.json"
  const body = JSON.stringify({ displayName: "one", password: "hidden" })
  const sha256 = createHash("sha256").update(body).digest("hex")
  const put = (path: string, text: string) => store.put(account, container, folder + "/" + path, Buffer.from(text), "application/json")
  const rights = effectiveRights(assignments, [viewer])
  const read = (path: string, access = rights) => broker({ operation: "get", container, name: folder + "/" + path }, access, actor)
  try {
    await store.createContainer(account, container)
    const meta = { TenantId: tenant, BackupFolder: folder, Items: {
      "DeviceConfigurations/one": { file: "one.json", sha256 }, "ConditionalAccessPolicies/other": { file: "other.json", sha256 },
    } }
    await put("metadata.json", JSON.stringify(meta))
    await put(path, body)
    await put(other, body)
    const items = unpack(await read("metadata.json")).Items
    expect(items).toEqual({ "DeviceConfigurations/one": { file: "one.json", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } })
    expect(JSON.stringify(items)).not.toContain(sha256)
    const redacted = await read(path)
    expect(redacted).toMatchObject({ redacted: true })
    expect(unpack(redacted)).toEqual({ displayName: "one", password: REDACTED })
    const restore = effectiveRights([{ sid: actor, role: "restoreOperator", workloads: ["intune"] }], [actor])
    expect(unpack(await read(path, restore)).password).toBe("hidden")
    expect(JSON.stringify(await broker({ operation: "list", container }, rights, actor))).not.toContain("other.json")
    for (const bad of [other, "../metadata.json", "DeviceConfigurations%2Fone.json", "DeviceConfigurations\\one.json", "DeviceConfigurations/no.json"]) {
      await expect(read(bad)).rejects.toThrow()
    }
    for (const bad of ["audit-logs", "other", "../intune-backups"]) await expect(broker({ operation: "list", container: bad }, rights, actor)).rejects.toThrow()
    await put(path, body + " ")
    await expect(read(path)).rejects.toMatchObject({ code: "unverified" })
    await put("metadata.json", JSON.stringify({ ...meta, TenantId: randomUUID() }))
    expect(await read("metadata.json")).toEqual({ missing: true })
  } finally { f.clean() }
})

it("signs shared webhook events, rejects private destinations and bounds failed delivery", async () => {
  const data = new Map<string, string>()
  const channel = { kind: "webhook" as const, url: "https://example.org/hook", signRequests: true, headerValue: "signing-value" }
  const send = vi.fn(async (_url: string, _request: { headers: Record<string, string>; body: string }) => 400)
  const alerts = serviceNotifications({ get: key => data.get(key) ?? null, set: (k, v) => data.set(k, v), delete: k => data.delete(k) },
    tenant, "1.2.3", new AbortController().signal, send)
  expect(() => alerts.save([{ ...channel, url: "https://127.0.0.1" }])).toThrow()
  alerts.save([channel])
  try {
    alerts.backup("Completed", new Date().toISOString(), "backup-2026-12-15-010000")
    expect(send).toHaveBeenCalledOnce()
    const request = send.mock.calls[0]![1]!
    expect(request.headers).toHaveProperty("x-tenuvault-signature")
    expect(JSON.stringify(request)).not.toContain(channel.headerValue)
    expect(JSON.stringify(alerts.status())).not.toContain(channel.url)
  } finally { send.mockRestore() }
})

it("reads the service's own encrypted tenant audit over the broker and never trusts a submitted actor", async () => {
  const f = fixture()
  let worker = f.start()
  try {
    await worker.dispatch(actor, { request: { action: "saveAccess", expected: 1, assignments }, token }, undefined, [admin])
    await worker.dispatch(viewer, { request: { action: "audit", event: { action: "report", result: "succeeded", workloads: ["intune"] } } })
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      for (let i = 0; i < 3; i++) await expect(worker.dispatch(viewer, { request: { action: "recovery" } })).rejects.toMatchObject({ code: "denied" })
      for (let i = 0; i < 4; i++) await expect(worker.dispatch(viewer, { request: { action: "audit", entry: null! } })).rejects.toMatchObject({ code: "invalid" })
      vi.setSystemTime(Date.now() + 60000)
      await worker.dispatch(actor, { request: { action: "recoverAudit" } }, undefined, [admin])
    } finally { vi.useRealTimers() }
    const entry = {
      id: randomUUID(), timestamp: new Date().toISOString(), eventType: AuditEventType.RESTORE_COMPLETED,
      result: AuditResult.SUCCESS, severity: AuditSeverity.INFO, action: "private input", windowsSid: admin,
      job: { operationId: tenant, runId: tenant, stage: "terminal" as const, status: "completed" as const,
        producer: "cloud-runbook" as const, producerPrincipalId: tenant, registrationId: tenant, counts: {} },
      user: { tenantId: tenant, id: tenant, email: "example@example.org", name: "Example" },
      resource: { type: "backup" as const, id: tenant, name: "private input" },
      context: { ipAddress: "private input", userAgent: "private input" },
    }
    const run = { tenantId: tenant, storageAccountName: localStorageAccountName(tenant), clientId: tenant }
    const { binding, input, stamp } = backupAudit({ ...run, id: randomUUID(), status: "Completed", progress: 100,
      progressMessage: "", startTime: entry.timestamp, log: [] }, run,
      { mode: "app-only", registrationId: tenant, storage: vi.fn(), graph: vi.fn() }, entry.user, "1.0.0")
    await worker.dispatch(viewer, { request: { action: "audit", entry: { ...input, ...stamp,
      user: { ...binding.user, tenantId: tenant }, context: entry.context } } })
    const submit = (value: typeof entry) => worker.dispatch(viewer, { request: { action: "audit", entry: value } })
    for (const action of ["Windows service activity", "Change service access"]) await expect(submit({ ...entry, action })).rejects.toMatchObject({ code: "invalid" })
    await expect(submit({ ...entry, user: { ...entry.user, name: "Backup Reader service principal" } })).rejects.toMatchObject({ code: "invalid" })
    await expect(submit({ ...entry, timestamp: "2099-01-01T00:00:00.000Z" })).rejects.toMatchObject({ code: "invalid" })
    entry.timestamp = "2024-01-01T00:00:00.000Z"
    await submit(entry)
    await submit(entry)
    await expect(submit({ ...entry, result: AuditResult.FAILURE })).rejects.toMatchObject({ code: "invalid" })
    await expect(submit({ ...entry, user: { ...entry.user, tenantId: randomUUID() } })).rejects.toMatchObject({ code: "invalid" })
    await expect(submit({ ...entry, action: "x".repeat(61000) })).rejects.toMatchObject({ code: "invalid" })
    await worker.stop()
    worker = f.start()
    const container = "audit-logs"
    const list = { action: "broker", query: { operation: "list", container } } as const
    await expect(worker.dispatch(viewer, { request: list })).rejects.toMatchObject({ code: "denied" })
    const lost = { ...list, query: { ...list.query, continuation: randomUUID() } }
    expect((await worker.dispatch(auditor, { request: lost })).page).toEqual({ retry: "expired" })
    const recent = (await worker.dispatch(auditor, { request: { action: "activity" } })).activity!
    expect(recent.entries.some(row => row.actor === auditor && row.action === "broker")).toBe(false)
    const page = (await worker.dispatch(auditor, { request: list })).page!
    if (!("entries" in page)) throw new Error("Missing audit entries")
    const entries = []
    for (const { name } of page.entries) {
      const result = await worker.dispatch(auditor, { request: { action: "broker", query: { operation: "get", container, name } } })
      entries.push(...unpack(result.page!).entries)
    }
    expect(entries.filter(row => row.details?.serviceAction === "recovery").map(row => row.details.count)).toContain(3)
    expect(entries.find(row => row.details?.serviceAction === "audit" && row.details.count === 4)).toMatchObject({
      details: { outcome: "failed" }, user: { id: viewer },
    })
    expect(entries.find(row => row.id === stamp.id)).toMatchObject({ windowsSid: viewer, desktopReceivedAt: expect.any(String),
      user: { name: "Desktop Backup Reader", id: "desktop" }, job: { producer: "desktop" }, details: { source: "desktop" } })
    const desktop = entries.filter(row => row.id === entry.id)
    expect(desktop).toHaveLength(1)
    expect(desktop[0]).toMatchObject({ windowsSid: viewer, timestamp: entry.timestamp, desktopReceivedAt: expect.any(String), details: { source: "desktop" }, user: { tenantId: tenant, email: entry.user.email } })
    expect(desktop[0].job.producer).toBe("desktop")
    expect(desktop[0].job.producerPrincipalId).toBeUndefined()
    expect(desktop[0].job.registrationId).toBeUndefined()
    expect(JSON.stringify(desktop)).not.toContain("private input")
    expect(entries.find(row => row.details?.serviceAction === "desktop.report")).toMatchObject({
      user: { id: viewer, tenantId: tenant }, details: { source: "windows-service", workloads: ["intune"] },
    })
    expect(entries.find(row => row.details?.serviceAction === "saveAccess")?.details.added).toHaveLength(3)
  } finally { await worker.stop(); f.clean() }
})

it("verifies large inventory and snapshot hashes, binds continuation chunks and filters the workload", async () => {
  const container = "intune-backups-large", folder = "backup-large-2026-12-15-010000"
  const account = "examplestorage"
  const type = "DeviceConfigurations", index = "_index/" + type + "/000000.json"
  const payload = JSON.stringify({ id: "one", members: Array.from({ length: 24000 }, () => ({ id: "one" })) })
  const sha = (text: string) => createHash("sha256").update(text).digest("hex")
  const rows = JSON.stringify([{ id: "one", file: "one.json", hash: "A".repeat(22), sha256: sha(payload) }])
  const meta = { TenantId: tenant, BackupFolder: folder, LargeIndexHashes: { [index]: sha(rows) },
    LargeItems: { [type]: { complete: true, version: 1, count: 1, shards: 1 } } }
  const path = "payload/" + folder + "/"
  const files = new Map([[folder + "/metadata.json", JSON.stringify(meta)], [path + index, rows], [path + type + "/one.json", payload]])
  const broker = historyBroker(tenant, account, async (input, init) => {
    const request = new Request(input, init)
    expect(request.method).toBe("GET")
    expect(request.url).toMatch(/^https:\/\/examplestorage\.blob\.core\.windows\.net\/intune-backups-large\//)
    const value = files.get(new URL(request.url).pathname.slice(container.length + 2))
    return value ? new Response(value) : new Response(null, { status: 404 })
  }, async () => "")
  const rights = effectiveRights(assignments, [viewer])
  const get = { operation: "get", container, name: path + type + "/one.json" } as const
  const first = await broker(get, rights, actor)
  if (!("data" in first) || !first.next) throw new Error("Expected continuation")
  await expect(broker({ ...get, offset: first.next }, rights, actor)).rejects.toMatchObject({ code: "unverified" })
  const next = await broker({ ...get, offset: first.next, digest: first.digest }, rights, actor)
  if (!("data" in next)) throw new Error("Expected final chunk")
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(next.data, "base64")]).toString()).toBe(payload)
  const other = effectiveRights([{ sid: actor, role: "viewer", workloads: ["entra"] }], [actor])
  await expect(broker({ ...get, name: path + index }, other, actor)).rejects.toMatchObject({ code: "denied" })
  files.set(path + index, rows + " ")
  await expect(broker(get, rights, actor)).rejects.toMatchObject({ code: "unverified" })
})

it("starts a single manual job through dispatch and retires a crashed manual claim", async () => {
  const { BackupReaderService } = await import("../src/main/auth/backup-reader")
  const runner = await import("../src/main/managed-backup/runner")
  const f = fixture()
  let worker = f.start()
  const db = new DatabaseSync(join(f.root, "managed.sqlite"))
  const send = (request: ManagedAction, group = admin) => worker.dispatch(actor, { request, token }, undefined, [group])
  let release!: () => void
  const started = new Promise<void>(resolve => { release = resolve })
  try {
    await send({ action: "saveAccess", expected: 1, assignments })
    await send({ action: "save", expected: 0, policy })
    await send({ action: "saved" })
    vi.spyOn(BackupReaderService.prototype, "status").mockReturnValue({ state: "verified", notAfter: "2030-01-01" } as ReturnType<typeof BackupReaderService.prototype.status>)
    const run = vi.spyOn(runner, "runManagedTick").mockImplementation(async host => {
      expect(host.claim?.slot).toMatch(/^manual-/)
      await started
      return { staging: "disabled", delivery: "idle" }
    })
    await expect(send({ action: "run" })).rejects.toMatchObject({ code: "denied" })
    expect((await send({ action: "run" }, operator)).status.running).toBe(true)
    await expect(send({ action: "run" }, operator)).rejects.toMatchObject({ code: "busy" })
    expect(run).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT COUNT(*) AS n FROM schedule_claims WHERE token IS NOT NULL").get()?.n).toBe(1)
    release()
    await worker.stop()
    worker = f.start()
    expect((await send({ action: "read" })).status.interrupted).toBe(true)
    expect(db.prepare("SELECT token,next_try FROM schedule_claims").get()).toMatchObject({ token: null, next_try: null })
  } finally { release(); vi.restoreAllMocks(); await worker.stop(); db.close(); f.clean() }
})

it("resumes outstanding notifications across restarts without resetting delivery attempts", async () => {
  const data = new Map<string, string>()
  const store = { get: (key: string) => data.get(key) ?? null, set: (k: string, v: string) => data.set(k, v), delete: (k: string) => data.delete(k) }
  const initial = new AbortController()
  const send = vi.fn(async () => 503)
  try {
    const alerts = serviceNotifications(store, tenant, "1.2.3", initial.signal, send)
    alerts.save([{ kind: "webhook", url: "https://example.org/hook" }])
    alerts.backup("Completed", new Date().toISOString(), "backup-2026-12-15-010000")
    initial.abort()
    await Promise.resolve()
    const key = "notifications.pending"
    expect(JSON.parse(data.get(key)!)[0].attempts).toBe(1)
    const resumed = new AbortController()
    serviceNotifications(store, tenant, "1.2.3", resumed.signal, send)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 3500 })
    resumed.abort()
    expect(JSON.parse(data.get(key)!)[0].attempts).toBe(2)
  } finally { send.mockRestore() }
})

it("blocks claims and schedule-only saves until an administrator repairs an unreadable policy", async () => {
  const f = fixture(), worker = f.start()
  const send = (request: ManagedAction, group = admin) => worker.dispatch(actor, { request, token }, undefined, [group])
  const db = new DatabaseSync(join(f.root, "managed.sqlite"))
  try {
    await send({ action: "saveAccess", expected: 1, assignments: [base, { sid: operator, role: "backupOperator", workloads: WORKLOADS }] })
    await send({ action: "save", expected: 0, policy })
    db.exec("UPDATE policy_history SET policy='broken'")
    const saved = (await send({ action: "read" })).status
    expect(saved.policyUnreadable).toBe(true)
    const repair = { action: "save" as const, expected: 1, policy: saved.policy! }
    await expect(send(repair, operator)).rejects.toMatchObject({ code: "denied" })
    await expect(send({ action: "run" }, operator)).rejects.toMatchObject({ code: "policyUnreadable" })
    const policies = new SharedPolicies(db, { authorize: () => actor, enrolled: () => true, plan: () => "pro" })
    for (const manual of [true, false]) expect(policies.claim(tenant, new Date(), manual)).toBeNull()
    expect((await send(repair)).status.policyUnreadable).toBeFalsy()
  } finally { db.close(); await worker.stop(); f.clean() }
})

it("groups desktop and failed activity separately from privileged successes", async () => {
  const { ServiceAccess } = await import("../src/main/managed-backup/access")
  const db = new DatabaseSync(":memory:")
  try {
    const access = new ServiceAccess(db, { administrator: admin, actor }, () => {})
    access.record(admin, "recovery", "succeeded")
    for (let i = 0; i < 2; i++) {
      access.record(actor, "desktop.backup", "succeeded")
      access.record(actor, "broker", "failed")
    }
    expect(access.page().entries.slice(0, 2).map(row => row.count)).toEqual([2, 2])
    db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10001) INSERT INTO activity(time,actor,action,result,detail) SELECT 'old',i,'broker','failed','{}' FROM n")
    access.record(viewer, "desktop.report", "succeeded")
    expect(db.prepare("SELECT count(*) n FROM activity WHERE action='recovery'").get()?.n).toBe(1)
    expect(db.prepare("SELECT count(*) n FROM activity").get()?.n).toBe(1002)
  } finally { db.close() }
})

it("keeps other callers' list cursors when one reader fills its allowance", async () => {
  const broker = historyBroker(tenant, "example", async () => new Response("<EnumerationResults><NextMarker>next</NextMarker></EnumerationResults>"), async () => "")
  const list = (sid: string, marker?: string) => broker({ container: BACKUP_CONTAINER, operation: "list", marker }, effectiveRights(assignments, [viewer]), sid)
  const first = await list(actor), own = await list(viewer)
  if (!("marker" in first) || !("marker" in own)) throw new Error("Missing cursor")
  for (let i = 0; i < 260; i++) await list(viewer)
  await expect(list(viewer, own.marker)).resolves.toEqual({ retry: "expired" })
  await expect(list(actor, first.marker)).resolves.toHaveProperty("marker")
})

it("bounds history even when storage token acquisition ignores cancellation", async () => {
  vi.useFakeTimers()
  try {
    const broker = historyBroker(tenant, "example", vi.fn(), () => new Promise(() => {}))
    const query = { operation: "list", container: BACKUP_CONTAINER } as const
    const rights = effectiveRights(assignments, [viewer])
    const result = broker(query, rights, viewer)
    await vi.advanceTimersByTimeAsync(450)
    const page = await result
    if (!("continuation" in page)) throw new Error("Missing continuation")
    await vi.advanceTimersByTimeAsync(30000)
    await expect(broker({ ...query, ...page }, rights, viewer)).resolves.toEqual({ retry: "expired" })
  } finally { vi.useRealTimers() }
})

it("throttles one SID without acknowledging its offline entry or blocking another caller", async () => {
  const f = fixture(), worker = f.start()
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    await worker.dispatch(actor, { request: { action: "saveAccess", expected: 1, assignments }, token }, undefined, [admin])
    const offline = randomUUID()
    const submit = (sid: string, id = randomUUID()) => worker.dispatch(sid, { request: { action: "audit", entry: {
      id, timestamp: "2024-01-01T00:00:00.000Z", eventType: AuditEventType.RESTORE_COMPLETED,
      result: AuditResult.SUCCESS, severity: AuditSeverity.INFO, action: "Restore",
      user: { tenantId: tenant, id: tenant, email: "example@example.org", name: "Example" },
      resource: { type: "backup", id: tenant, name: "Backup" }, context: { ipAddress: "", userAgent: "" },
    } } })
    for (let i = 0; i < 120; i++) await submit(viewer)
    await expect(submit(viewer, offline)).rejects.toMatchObject({ code: "unavailable" })
    await submit(operator)
    clock.mockReturnValue(now + 60000)
    await submit(viewer, offline)
  } finally { clock.mockRestore(); await worker.stop(); f.clean() }
})

it.each([false, true])("preserves access and approved copies across role switch, restart and redeployment (multi=%s)", async multi => {
  const f = fixture()
  const file = join(f.root, "deployment.json")
  const destinations = ["first", "second"].map(name => ({ kind: "folder", root: join(f.root, name) }))
  for (const destination of destinations) mkdirSync(destination.root)
  const initial = multi ? { destinations } : { secondary: destinations[0] }
  const access = { administrator: admin, actor }
  let worker: ReturnType<typeof f.start> | undefined
  try {
    writeFileSync(file, JSON.stringify(initial))
    worker = f.start("operators")
    expect((await worker.dispatch(actor, { request: { action: "read" } })).status.schemaVersion).toBe(multi ? 4 : 2)
    await worker.stop()
    writeFileSync(file, JSON.stringify({ ...initial, access }))
    worker = f.start()
    const send = (request: ManagedAction, group = admin) => worker!.dispatch(actor, { request, token }, undefined, [group])
    const members: Assignment[] = [base, { sid: operator, role: "backupOperator", workloads: WORKLOADS }]
    const change = await send({ action: "saveAccess", expected: 1, assignments: members })
    expect(change.status.schemaVersion).toBe(multi ? 5 : 3)
    await worker.stop()
    writeFileSync(file, JSON.stringify({ destinations, access: { ...access, resetId: randomUUID() } }))
    for (let i = 0; i < 2; i++) {
      worker = f.start()
      const current = await send({ action: "access" })
      expect(current.status.schemaVersion).toBe(5)
      expect(current.access).toMatchObject({ revision: 3, assignments: change.access!.assignments })
      expect((await send({ action: "activity" })).activity?.entries.map(row => row.action)).toEqual(expect.arrayContaining(["saveAccess", "resetAccess"]))
      expect(current.status.copies?.destinations).toHaveLength(2)
      if (!i) {
        const [secondaryId, additionalId] = current.status.copies!.destinations!.map(row => row.destinationId!)
        await send({ action: "save", expected: 0, policy: { ...policy, secondaryId: secondaryId!, additionalId } })
        const visible = (await send({ action: "read" }, operator)).status
        for (const id of [secondaryId!, additionalId!]) expect(JSON.stringify(visible)).not.toContain(id)
        await send({ action: "save", expected: 1, policy: { ...visible.policy!, schedule: { ...policy.schedule, time: "07:00" } } }, operator)
        expect((await send({ action: "read" })).status.policy).toMatchObject({ secondaryId, additionalId, schedule: { time: "07:00" } })
      }
      await worker.stop()
      worker = undefined
    }
    writeFileSync(file, JSON.stringify({ destinations: destinations.slice(0, 1), access }))
    worker = f.start()
    const before = (await send({ action: "read" })).status
    const visible = (await send({ action: "read" }, operator)).status
    await expect(send({ action: "save", expected: visible.revision, policy: visible.policy! }, operator)).rejects.toThrow("An Administrator must review the copy destinations")
    expect((await send({ action: "read" })).status.policy).toEqual(before.policy)
    await worker.stop()
    worker = undefined
    writeFileSync(file, JSON.stringify({ destinations }))
    expect(() => f.start("operators")).toThrow("Unsupported service database")
    writeFileSync(file, JSON.stringify({ secondary: destinations[0], access }))
    expect(() => f.start()).toThrow("Unsupported service database")
  } finally { await worker?.stop(); f.clean() }
})
