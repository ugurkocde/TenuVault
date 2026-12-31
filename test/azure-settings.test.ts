import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { runInNewContext } from "node:vm"
import { expect, it, vi } from "vitest"
import { desktopRetention } from "./helpers/azure-retention"
import { BackupScheduler } from "../src/main/backup/scheduler"
import { BackupScopes } from "../src/main/backup/scopes"
import { ModuleSettings } from "../src/main/services/settings"
import { AccessGate } from "../src/main/managed-backup/gate"
import { effectiveRights, WORKLOADS } from "../src/shared/managed-access"
import { AzureSettings } from "../src/main/settings-transfer/azure"
import type { AzureDesktopPolicy } from "../src/shared/azure-settings"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { includedTypes, normalizeScope } from "../src/shared/intune/scope"
import { memoryStore } from "./helpers"

const tenant = "11111111-1111-4111-8111-111111111111"
const clientId = "22222222-2222-4222-8222-222222222222"

function blob() {
  let value = ""
  let tag = 0
  let race = false
  let offline = false
  let beforeWrite = () => {}
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe(`https://teststore.blob.core.windows.net/tenant-metadata/${tenant}/backup-settings.json`)
    expect(init?.redirect).toBe("error")
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer delegated")
    if (offline) return new Response("PRIVATE", { status: 403 })
    const etag = '"' + tag + '"'
    if (init?.method === "PUT") {
      const headers = new Headers(init.headers)
      expect(headers.get(tag ? "if-match" : "if-none-match")).toBe(tag ? etag : "*")
      if (race) return new Response(null, { status: 412 })
      beforeWrite()
      value = String(init.body)
      return new Response(null, { status: 201, headers: { etag: '"' + ++tag + '"' } })
    }
    return value ? new Response(value, { headers: { etag } }) : new Response(null, { status: 404, headers: { "x-ms-error-code": "BlobNotFound" } })
  })
  return { fetch, reset() { value = ""; tag = 0 }, read: () => JSON.parse(value), replace(text: string) { value = text; tag++ }, race() { race = true },
    duringWrite(fn: () => void) { beforeWrite = fn }, offline() { offline = true } }
}

function profile(remote: ReturnType<typeof blob>, admin: string, store = memoryStore(), gate?: AccessGate) {
  const modules = new ModuleSettings(store)
  const scopes = new BackupScopes(store)
  const policy: AzureDesktopPolicy = { retentionDays: 60, retentionMonths: 6, retentionYears: 2, schedule: null }
  const login = { clientId, account: "teststore", homeAccountId: admin }
  const token = vi.fn(async () => "delegated")
  const allowed = { value: true }
  const replaced = vi.fn()
  const sync = new AzureSettings({
    replaced, canRefresh: gate && (id => gate.canEditConfig(id, false)),
    authorize: async () => { if (!allowed.value) throw new Error("denied") },
    store, modules, scopes, connection: () => ({ ...login }), token, fetch: remote.fetch,
    changed: vi.fn(), policy: () => policy, busy: () => false, audit: (_, run) => run(),
  })
  const review = async () => (await sync.run(tenant, { action: "review" })).preview!.id
  const choose = async (action: "accept" | "publish") => sync.run(tenant, { action, review: await review() })
  const refresh = () => sync.run(tenant, { action: "refresh" })
  return { allowed, replaced, sync, modules, scopes, token, policy, login, choose, refresh, review, store }
}

it("keeps opted-out profiles offline, binds the tenant, and publishes only the approved settings", async () => {
  const remote = blob()
  const user = profile(remote, "ADA-PRIVATE")
  user.modules.setAccess(tenant, "intune", "restore")
  user.modules.setArea(tenant, "intune", "cloudPki", true)
  user.policy.schedule = Object.assign({ tenantId: tenant, enabled: true, frequency: "daily" as const, time: "09:30" }, { lastMessage: "PRIVATE" })
  await user.sync.tick([tenant])
  await user.refresh()
  expect(user.token).not.toHaveBeenCalled()
  const status = await user.choose("publish")
  expect(status).toMatchObject({ enabled: true, revision: 1, owner: true })
  expect(remote.read()).toMatchObject({ tenant, policy: { schedule: { time: "09:30" } }, coverage: { selection: { areas: { intune: ["cloudPki"] } } } })
  expect(JSON.stringify(remote.read())).not.toMatch(/PRIVATE|restore|delegated|clientId/)
  expect(user.sync.follower(tenant, "teststore")).toBe(false)
  const calls = remote.fetch.mock.calls.length
  user.login.homeAccountId = "another admin"
  expect(await user.refresh()).toMatchObject({ problem: "changed" })
  expect(remote.fetch).toHaveBeenCalledTimes(calls)
  await user.sync.run(tenant, { action: "disconnect" })
  await user.sync.tick([tenant])
  expect(remote.fetch).toHaveBeenCalledTimes(calls)
})

it("applies reviewed coverage atomically without copying access, running another schedule or doing cleanup", async () => {
  const remote = blob()
  const first = profile(remote, "A")
  const second = profile(remote, "B")
  first.scopes.set(tenant, { excluded: [] })
  first.modules.set(tenant, "conditionalAccess", true)
  first.modules.setAccess(tenant, "conditionalAccess", "restore")
  await first.choose("publish")
  second.policy.schedule = { tenantId: tenant, enabled: true, frequency: "daily", time: "05:00" }
  expect(await second.sync.run(tenant, { action: "review" })).toMatchObject({ problem: "schedule", enabled: false })
  second.policy.schedule.enabled = false
  expect(await second.choose("accept")).toMatchObject({ owner: false, enabled: true, revision: 1 })
  expect(second.modules.get(tenant).conditionalAccess).toMatchObject({ enabled: true, access: "backup" })
  expect(second.scopes.get(tenant).scope.excluded).toEqual([])
  expect(second.sync.follower(tenant, "teststore")).toBe(true)
  expect(second.sync.follower(tenant, "different")).toBe(false)
  first.policy.retentionDays = 90
  first.scopes.set(tenant, { excluded: ["Apps"] })
  await first.sync.tick([tenant])
  expect(await second.refresh()).toMatchObject({ problem: "review" })
  expect(await second.choose("accept")).toMatchObject({ revision: 2, policy: { retentionDays: 90 } })
  expect(second.policy.retentionDays).toBe(60)
  expect(second.scopes.get(tenant).scope.excluded).toEqual(["Apps"])
  second.scopes.set(tenant, { excluded: ["Apps", "DeviceConfigurations"] })
  await second.refresh()
  expect(await first.refresh()).toMatchObject({ problem: "review" })
  expect(first.scopes.get(tenant).scope.excluded).toEqual(["Apps"])
  await first.choose("accept")
  expect(first.scopes.get(tenant)).toEqual(second.scopes.get(tenant))
})

it("detects conflicting edits, stale previews and racing ETags without losing a local edit", async () => {
  const remote = blob()
  const first = profile(remote, "A"), second = profile(remote, "B")
  await first.choose("publish")
  await second.choose("accept")
  second.scopes.set(tenant, { excluded: [] })
  first.scopes.set(tenant, { excluded: ["Apps", "DeviceConfigurations"] })
  const before = await second.review()
  await first.refresh()
  expect(await second.sync.run(tenant, { action: "publish", review: before })).toMatchObject({ problem: "changed" })
  expect(await second.refresh()).toMatchObject({ problem: "review" })
  expect(second.scopes.get(tenant).scope.excluded).toEqual([])
  remote.race()
  expect(await second.choose("publish")).toMatchObject({ problem: "changed" })
  expect(remote.read().revision).toBe(2)
})

it("refuses a stale scope form after a background pull and accepts a fresh edit", async () => {
  const remote = blob()
  const owner = profile(remote, "A"), editor = profile(remote, "B")
  const source = readFileSync("src/main/index.ts", "utf8")
  const handler = (name: string) => {
    const start = source.indexOf('  handleTrusted("backups:' + name + '"')
    return runInNewContext(stripTypeScriptTypes(source.slice(start, source.indexOf("\n  })", start) + 5)), {
      handleTrusted: (_: string, fn: unknown) => fn, normalizeScope, includedTypes, say: String,
      scopes: editor.scopes, moduleSettings: editor.modules, azureSettings: editor.sync, readerScheduled: () => false,
    })
  }
  const get = handler("scope"), set = handler("setScope")
  expect(get(null, tenant).scopeVersion).toBeUndefined()
  await owner.choose("publish")
  await editor.choose("accept")
  const before = get(null, tenant).scopeVersion
  expect(before).toBeTruthy()
  owner.scopes.set(tenant, { excluded: [] })
  await owner.refresh()
  await editor.refresh()
  const changes = { excluded: ["DeviceConfigurations"] }
  for (const stale of [undefined, before]) expect(() => set(null, tenant, changes, stale)).toThrow("Backup choices changed")
  const current = get(null, tenant)
  expect(current.scope.excluded).toEqual([])
  const after = set(null, tenant, changes, current.scopeVersion)
  expect(after.scopeVersion).not.toBe(current.scopeVersion)
  expect(get(null, tenant)).toMatchObject({ scope: changes, scopeVersion: after.scopeVersion })
})

it("preserves edits made while uploading and refuses a changed account mid-flight", async () => {
  const remote = blob()
  const first = profile(remote, "A")
  remote.duringWrite(() => first.scopes.set(tenant, { excluded: [] }))
  await first.choose("publish")
  expect(remote.read().coverage.scope.excluded).toEqual(["Apps"])
  await first.refresh()
  expect(remote.read().coverage.scope.excluded).toEqual([])
  first.scopes.set(tenant, { excluded: ["Apps"] })
  remote.duringWrite(() => { first.login.account = "other" })
  expect(await first.refresh()).toMatchObject({ problem: "changed" })
  expect((await first.sync.run(tenant, { action: "status" })).enabled).toBe(false)
})

it("blocks cross-tenant, unexpected, oversized, rolled back, missing and unreadable content", async () => {
  const remote = blob()
  const user = profile(remote, "A")
  await user.choose("publish")
  const doc = remote.read()
  for (const bad of [{ ...doc, tenant: clientId }, { ...doc, token: "PRIVATE" }, { ...doc, owner: "unknown" },
    { ...doc, coverage: { ...doc.coverage, scope: { excluded: [null] } } }]) {
    remote.replace(JSON.stringify(bad))
    expect(await user.refresh()).toMatchObject({ problem: "invalid" })
  }
  remote.replace("x".repeat(65537))
  expect(await user.refresh()).toMatchObject({ problem: "invalid" })
  remote.replace(JSON.stringify(doc))
  expect(await user.refresh()).toMatchObject({ problem: undefined })
  remote.replace("")
  expect(await user.refresh()).toMatchObject({ problem: "missing" })
  remote.offline()
  expect(await user.refresh()).toMatchObject({ problem: "access" })
  expect(remote.fetch.mock.calls.filter(call => call[1]?.method === "PUT")).toHaveLength(1)
})

it("keeps cleanup and scheduling blocked for damaged enrolments", async () => {
  const remote = blob()
  const owner = profile(remote, "A"), joined = profile(remote, "B")
  await owner.choose("publish")
  await joined.choose("accept")
  const name = "azureBackupChoices." + tenant + ".teststore"
  for (const damaged of ["null", "", "{}", '{"document":{}}', "{"]) {
    joined.store.set(name, damaged)
    expect(joined.sync.follower(tenant, "teststore"), damaged).toBe(true)
    expect(await joined.sync.run(tenant, { action: "status" })).toMatchObject({ enabled: true, owner: false, problem: "damaged" })
    expect(joined.sync.scopeVersion(tenant)).toBeTruthy()
    expect(await joined.refresh()).toMatchObject({ problem: "damaged" })
    expect(joined.store.get(name)).toBe(damaged)
  }
  await joined.sync.run(tenant, { action: "disconnect" })
  expect(await joined.choose("accept")).toMatchObject({ enabled: true, owner: false })
  const stored = JSON.parse(owner.store.get(name)!)
  for (const bad of [{ ...stored, identity: "" }, { ...stored, etag: null }, { ...stored, document: { owner: stored.document.owner } }]) {
    owner.store.set(name, JSON.stringify(bad))
    expect(owner.sync.follower(tenant, "teststore")).toBe(true)
  }
})

it("rechecks permission after acquiring a token and before contacting storage", async () => {
  const remote = blob()
  const user = profile(remote, "A")
  await user.choose("publish")
  remote.fetch.mockClear()
  user.token.mockImplementation(async () => { user.allowed.value = false; return "delegated" })
  await user.sync.tick([tenant])
  expect(remote.fetch).not.toHaveBeenCalled()
})

it("requires review when a container writer excludes types on a follower", async () => {
  const remote = blob()
  const first = profile(remote, "A"), second = profile(remote, "B")
  first.scopes.set(tenant, { excluded: [] })
  await first.choose("publish")
  await second.choose("accept")
  const doc = remote.read()
  doc.revision++
  doc.coverage.scope.excluded = ["Apps"]
  remote.replace(JSON.stringify(doc))
  expect(await second.refresh()).toMatchObject({ problem: "review" })
  expect(second.scopes.get(tenant).scope.excluded).toEqual([])
})

it("rechecks access before a conditional update and its verification read", async () => {
  const remote = blob()
  const user = profile(remote, "A")
  await user.choose("publish")
  user.scopes.set(tenant, { excluded: [] })
  const fetch = remote.fetch.getMockImplementation()!
  remote.fetch.mockClear().mockImplementationOnce(async (...args) => {
    const response = await fetch(...args)
    user.allowed.value = false
    return response
  })
  expect(await user.refresh()).toMatchObject({ problem: "access" })
  expect(remote.fetch).toHaveBeenCalledTimes(1)
  user.allowed.value = true
  remote.duringWrite(() => { user.allowed.value = false })
  expect(await user.refresh()).toMatchObject({ problem: "access", revision: 1 })
  expect(remote.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "PUT"])
})

it("retires the old owner only after seeing a valid new publisher and persists the hold until review", async () => {
  const remote = blob()
  const a = profile(remote, "A"), b = profile(remote, "B")
  await a.choose("publish")
  await b.choose("accept")
  const original = remote.read()
  remote.replace(JSON.stringify({ ...original, owner: clientId, extra: true }))
  expect(await a.refresh()).toMatchObject({ problem: "invalid", owner: true })
  remote.replace("")
  expect(await a.refresh()).toMatchObject({ problem: "missing", owner: true })
  expect(a.replaced).not.toHaveBeenCalled()
  await b.sync.run(tenant, { action: "disconnect" })
  const review = await b.sync.run(tenant, { action: "review" })
  expect(review.preview?.republish).toBe(true)
  // The missing blob starts a fresh ETag sequence.
  remote.reset()
  expect(await b.choose("publish")).toMatchObject({ owner: true, revision: 1 })
  a.policy.schedule = { tenantId: tenant, enabled: true, frequency: "daily", time: "07:00" }
  expect(await a.refresh()).toMatchObject({ problem: "replaced", owner: false })
  expect(a.replaced).toHaveBeenCalledWith(tenant)
  const restart = profile(remote, "A", a.store)
  expect(restart.sync.localStatus(tenant)).toEqual({ enabled: true, account: "teststore", owner: false, problem: "replaced" })
  expect(restart.sync.follower(tenant, "teststore")).toBe(true)
  expect(await restart.refresh()).toMatchObject({ problem: "replaced" })
  expect(await restart.choose("accept")).toMatchObject({ owner: false, enabled: true, problem: undefined })
  expect((await b.refresh()).owner).toBe(true)
})

it("keeps ownership and the wire selection across reordering and retirement of an excluded type", async () => {
  const remote = blob()
  const a = profile(remote, "A"), b = profile(remote, "B")
  a.scopes.set(tenant, { excluded: ["Apps", "DeviceConfigurations"] })
  await a.choose("publish")
  await b.choose("accept")
  const snapshot = remote.read()
  const types = [...INTUNE_TYPES]
  try {
    INTUNE_TYPES.reverse()
    for (const user of [a, b]) expect(await user.refresh()).toMatchObject({ revision: 1, problem: undefined })
    INTUNE_TYPES.splice(INTUNE_TYPES.findIndex(type => type.folder === "Apps"), 1)
    for (const user of [a, b]) {
      expect(user.sync.follower(tenant, "teststore")).toBe(user === b)
      expect(await user.refresh()).toMatchObject({ problem: "update", owner: user === a })
    }
    expect(remote.read()).toEqual(snapshot)
  } finally { INTUNE_TYPES.splice(0, INTUNE_TYPES.length, ...types) }
  expect((await a.refresh()).problem).toBeUndefined()
})

it("does not overwrite unfamiliar exclusions, areas or services when two versions edit the same file", async () => {
  const remote = blob()
  const a = profile(remote, "A"), b = profile(remote, "B")
  await a.choose("publish")
  await b.choose("accept")
  a.scopes.set(tenant, { excluded: [] })
  const original = remote.read()
  for (const field of ["scope", "area", "service"]) {
    const next = structuredClone(original)
    next.revision++
    if (field === "scope") next.coverage.scope.excluded.push("NewIntuneType")
    if (field === "area") next.coverage.selection.areas.intune.push("newArea")
    if (field === "service") {
      next.coverage.selection.services.push("newService")
      next.coverage.selection.areas.newService = []
    }
    remote.replace(JSON.stringify(next))
    for (const user of [a, b]) {
      expect(await user.refresh()).toMatchObject({ problem: "update", owner: user === a })
      expect(await user.sync.run(tenant, { action: "publish", review: "old" })).toMatchObject({ problem: "update" })
      expect(user.scopes.get(tenant).scope.excluded).toEqual(user === a ? [] : ["Apps"])
    }
    expect(remote.read()).toEqual(next)
  }
})

it("keeps local status and denied background checks quiet for a Backup Operator", async () => {
  const remote = blob()
  const audit = vi.fn()
  const mode = vi.fn(async () => "roles" as const)
  const read = vi.fn(async () => ({
    mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0.0", account: "teststore", workloads: WORKLOADS,
    revision: 1, savedKey: false, secondaryId: null, pending: 0, stagingPending: false,
    transferring: false, interrupted: false, running: false,
    rights: effectiveRights([{ sid: tenant, role: "backupOperator", workloads: WORKLOADS }], [tenant]),
  } satisfies import("../src/shared/managed-backup").ManagedStatus))
  const gate = new AccessGate({ enabled: true, mode, read, audit, tenants: () => [tenant], account: () => "teststore",
    selection: () => ({ services: ["intune"] }), jobTenant: () => undefined })
  const store = memoryStore()
  const operator = profile(remote, "B", store, gate)
  await operator.sync.tick([tenant])
  expect(mode).not.toHaveBeenCalled()
  await gate.effective(tenant)
  await gate.ipc("settings:azureStatus", [tenant])
  expect(operator.sync.localStatus(tenant)).toMatchObject({ enabled: false })
  await profile(remote, "A").choose("publish")
  await profile(remote, "B", store).choose("accept")
  remote.fetch.mockClear()
  await gate.ipc("settings:azureStatus", [tenant])
  expect(operator.sync.localStatus(tenant)).toEqual({ owner: false, enabled: true, account: "teststore", problem: undefined })
  await operator.sync.tick([tenant])
  expect(mode).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(1)
  expect(audit).not.toHaveBeenCalled()
  expect(operator.token).not.toHaveBeenCalled()
  expect(remote.fetch).not.toHaveBeenCalled()
})

it("requires review of a repaired remote document when only the saved baseline is obsolete", async () => {
  const remote = blob()
  const a = profile(remote, "A"), b = profile(remote, "B")
  await a.choose("publish")
  await b.choose("accept")
  const name = "azureBackupChoices." + tenant + ".teststore"
  remote.replace(JSON.stringify({ ...remote.read(), revision: 2 }))
  for (const user of [a, b]) {
    const saved = JSON.parse(user.store.get(name)!)
    saved.document.coverage.scope.excluded.push("RetiredType")
    user.store.set(name, JSON.stringify(saved))
    const result = await user.refresh()
    expect(result).toMatchObject({ problem: "review", preview: { acceptOnly: true } })
    expect(await user.choose("publish")).toMatchObject({ problem: "review" })
    expect(await user.choose("accept")).toMatchObject({ problem: undefined, owner: user === a })
    expect(user.store.get(name)).not.toContain("RetiredType")
    expect((await user.refresh()).problem).toBeUndefined()
  }
  expect(remote.read().revision).toBe(2)
})

it("warns once on publisher change, reports the current error and requires review even after restoration", async () => {
  const remote = blob(), user = profile(remote, "A")
  await user.choose("publish")
  const original = remote.read()
  remote.replace(JSON.stringify({ ...original, owner: clientId }))
  expect(await user.refresh()).toMatchObject({ owner: false, problem: "replaced" })
  await user.refresh()
  expect(user.replaced).toHaveBeenCalledTimes(1)
  user.allowed.value = false
  expect(await user.sync.run(tenant, { action: "review" })).toMatchObject({ problem: "access", enabled: true, owner: false })
  user.allowed.value = true
  remote.replace("{")
  expect(await user.refresh()).toMatchObject({ problem: "invalid", owner: false })
  remote.replace("")
  expect(await user.refresh()).toMatchObject({ problem: "missing", owner: false })
  remote.replace(JSON.stringify(original))
  expect(await user.refresh()).toMatchObject({ problem: "replaced", owner: false })
  expect(await user.choose("accept")).toMatchObject({ problem: undefined, owner: true })
})

it("bounds all closed-app ownership reads and ignores a late token", async () => {
  const remote = blob(), user = profile(remote, "A")
  expect(await user.sync.refreshDue([tenant])).toEqual([])
  expect(user.token).not.toHaveBeenCalled()
  await user.choose("publish")
  remote.fetch.mockClear()
  vi.useFakeTimers()
  try {
    let release!: (token: string) => void
    user.token.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const done = vi.fn()
    const wait = user.sync.refreshDue([tenant]).then(done)
    await vi.advanceTimersByTimeAsync(4999)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await wait
    expect(done).toHaveBeenCalledWith([tenant])
    expect(user.sync.holdClosedAppCleanup(tenant, "teststore")).toBe(true)
    release("delegated")
    await vi.advanceTimersByTimeAsync(1)
    expect(remote.fetch).not.toHaveBeenCalled()
    expect(user.sync.localStatus(tenant).owner).toBe(true)
  } finally { vi.useRealTimers() }
})

it.each(["replaced", "offline", "reader", "lost profile", "confirmed"])("checks due closed-app slots before dispatch (%s)", async scenario => {
  const remote = blob(), user = profile(remote, "A")
  await user.choose("publish")
  if (scenario === "replaced") remote.replace(JSON.stringify({ ...remote.read(), owner: clientId }))
  if (scenario === "offline") remote.offline()
  if (scenario === "reader") user.login.homeAccountId = ""
  if (scenario === "lost profile") user.store.delete("azureBackupChoices." + tenant + ".teststore.profile")
  const source = readFileSync("src/main/index.ts", "utf8")
  const { hooks } = desktopRetention(user.sync, () => {})
  const start = vi.fn(), remove = vi.fn(), notifyFailure = vi.fn()
  const blocked = scenario === "replaced" || scenario === "lost profile"
  const run = runInNewContext(stripTypeScriptTypes(source.slice(source.indexOf("const runScheduledBackup ="), source.indexOf("let attemptedSlots =")) + "runScheduledBackup"), {
    azureSettings: user.sync, tenantProfile: () => ({ ...user.login, storageAccountName: user.login.account }),
    failedAttempts: { record: () => true }, notifyFailure, connections: { needsSignInMethod: () => false },
    refuseUnlicensedBackup: async () => undefined, refusals: {}, LATE_SLOT_MS: Infinity,
    engine: { liveRuns: () => [] }, scheduler: { stored: () => [] }, scopes: user.scopes,
    runUnattended: async () => {
      start()
      hooks.onQueued({ id: "job", tenantId: tenant, storageAccountName: "teststore" }, { trigger: "scheduled" })
      if (!hooks.holdRetention(tenant, "job")) remove()
      return { repeatedRefusal: true }
    },
    scheduledResult: () => ({ status: "Completed", message: "" }),
  })
  let now = new Date(2026, 9, 10, 1)
  const scheduler = new BackupScheduler(user.store, (id, retry, slot) => run(id, "scheduled", retry, slot), () => {}, () => now)
  scheduler.set({ tenantId: tenant, enabled: true, frequency: "daily", time: "02:00" })
  now = new Date(2026, 9, 10, 3)
  const tick = source.slice(source.indexOf("tick: async () => {", source.indexOf("await runHeadless({")), source.indexOf("drain: async () => {", source.indexOf("await runHeadless({")))
  const logScheduledRun = vi.fn()
  await runInNewContext("({" + tick + "}).tick()", {
    logScheduledRun, scheduler, azureSettings: user.sync, preferences: { get: () => ({ closedAppBackups: true }) }, initialReconciliation: Promise.resolve(),
  })
  if (scenario === "offline" || scenario === "reader") {
    expect(logScheduledRun).toHaveBeenCalledWith(expect.stringContaining("Skipping Azure cleanup"))
    expect(hooks.holdRetention(tenant, "job")).toBe("unconfirmed")
  } else expect(logScheduledRun).not.toHaveBeenCalled()
  if (scenario === "lost profile") expect(notifyFailure.mock.calls[0]?.[2]).toContain("damaged")
  expect(start).toHaveBeenCalledTimes(blocked ? 0 : 1)
  expect(remove).toHaveBeenCalledTimes(scenario === "confirmed" ? 1 : 0)
  expect(notifyFailure).toHaveBeenCalledTimes(blocked ? 1 : 0)
  expect(scheduler.stored()[0]?.lastStatus).toBe(blocked ? "Failed" : "Completed")
})

it("updates only the ETag after an identical restore and refuses conflicting or older revisions", async () => {
  const remote = blob(), owner = profile(remote, "A"), follower = profile(remote, "B")
  await owner.choose("publish")
  const first = remote.read()
  owner.policy.retentionDays++
  await owner.refresh()
  await follower.choose("accept")
  const current = remote.read()
  const name = "azureBackupChoices." + tenant + ".teststore"
  remote.fetch.mockClear()
  remote.replace(JSON.stringify(current))
  for (const user of [owner, follower]) {
    expect(await user.refresh()).toMatchObject({ owner: user === owner, problem: undefined })
    expect(JSON.parse(user.store.get(name)!).etag).toBe('"3"')
  }
  owner.policy.retentionDays++
  remote.replace(JSON.stringify(current))
  expect(await owner.sync.refreshDue([tenant])).toEqual([])
  expect(JSON.parse(owner.store.get(name)!)).toMatchObject({ etag: '"4"', document: current })
  for (const doc of [{ ...current, policy: first.policy }, first]) {
    remote.replace(JSON.stringify(doc))
    expect(await owner.sync.refreshDue([tenant])).toEqual([tenant])
    for (const user of [owner, follower]) expect(await user.refresh()).toMatchObject({ problem: "rollback" })
  }
  expect(remote.fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true)
})

it("detects publisher ID damage and still reads legacy enrolments without the marker", async () => {
  const remote = blob(), user = profile(remote, "A")
  await user.choose("publish")
  const name = "azureBackupChoices." + tenant + ".teststore"
  const legacy = JSON.parse(user.store.get(name)!)
  const id = user.store.get(name + ".profile")!
  expect(legacy.publisher).toBe(true)
  expect(remote.read()).not.toHaveProperty("publisher")
  user.store.set(name + ".profile", clientId)
  expect(user.sync.localStatus(tenant)).toMatchObject({ enabled: true, owner: false, problem: "damaged" })
  expect(user.sync.follower(tenant, "teststore")).toBe(true)
  delete legacy.publisher
  user.store.set(name, JSON.stringify(legacy))
  user.store.set(name + ".profile", id)
  expect(user.sync.localStatus(tenant)).toMatchObject({ enabled: true, owner: true, problem: undefined })
})
