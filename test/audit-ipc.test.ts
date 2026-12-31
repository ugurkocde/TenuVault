import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { runInNewContext } from "node:vm"
import { expect, it } from "vitest"
import { auditChange, operationAudit } from "../src/main/api/operation-audit"

// Exercise the real registered callbacks without starting Electron or accessing a tenant.
const source = readFileSync("src/main/index.ts", "utf8")
const id = "11111111-1111-1111-1111-111111111111"
function harness(channel: string, extra = {}) {
  const start = source.indexOf('  handleTrusted("' + channel + '"')
  expect(start).toBeGreaterThan(0)
  const code = source.slice(start, source.indexOf("\n", source.indexOf("\n  })", start) + 1))
  const effects: string[] = []
  const step = (name: string) => () => { effects.push(name) }
  const removal = source.slice(source.indexOf("  const prepareReaderRemoval ="), source.indexOf("  moduleSettings.setAccess ="))
  const callback = runInNewContext(stripTypeScriptTypes(removal + code), {
    handleTrusted: (_: string, fn: unknown) => fn, auditChange, operationAudit, isGuid: () => true,
    scheduler: { remove: step("remove"), list: () => { effects.push("list"); return [] }, stored: () => [] },
    connections: { switchForIpc: async () => { effects.push("switch"); return { result: { account: { tenantId: id }, saved: true } } }, saveProfiles: step("save") },
    returnToApp: () => {}, notifyAccountChange: step("notify"), pushLicense: step("license"),
    mainWindow: { webContents: { send: step("send") } }, tray: { refresh: step("refresh") }, health: { check: step("check"), connectionsChanged: step("changed") },
    signedInTenants: () => { effects.push("tenants"); return [id] }, withStatus: async (run: () => unknown) => { effects.push("begin"); await run(); effects.push("status"); return "ok" },
    license: { setKey: step("activate"), replaceKey: step("replace"), entitlementToken: () => "test" },
    retryAudit: step("retry"), rendererStorageKey: String, rendererStorageValue: String, connectedTenantIds: () => [id], tenantProfile: () => ({ storageAccountName: "store" }),
    process: { platform: "win32" }, __TV_LAB_BUILD__: false, connectedTenant: String, localStorageAccountName: () => "local",
    gate: { status: async () => undefined },
    managed: { connect: step("persist"), request: async () => { effects.push("request"); return { status: "saved" } } },
    appStore: { set: step("persist") }, ...extra,
  })
  return { invoke: (...args: unknown[]) => callback(null, ...args), effects }
}

it("schedules:remove removes synchronously before returning a cloneable list", () => {
  const { invoke, effects } = harness("schedules:remove")
  expect(structuredClone(invoke(id))).toEqual([])
  expect(effects).toEqual(["remove", "list"])
})
it("auth:switchConnection switches before notifying and strips the account", async () => {
  const { invoke, effects } = harness("auth:switchConnection")
  expect(await invoke(id, "target")).toEqual({ result: { saved: true } })
  expect(effects).toEqual(["switch", "notify", "license", "list", "send", "refresh", "check"])
})
it.each([["setKey", "activate"], ["replaceKey", "replace"]])("license:%s preserves status wrapper ordering", async (method, effect) => {
  const { invoke, effects } = harness("license:" + method)
  expect(await invoke("fixture")).toBe("ok")
  expect(effects).toEqual(["begin", "tenants", effect, "status"])
})
it("storage:set saves before invalidating health", () => {
  const { invoke, effects } = harness("storage:set")
  expect(invoke("tenuvault_tenants", "[]")).toBeUndefined()
  expect(effects).toEqual(["save", "retry", "changed"])
})
it("backups:managed commits the connection after a successful save", async () => {
  const { invoke, effects } = harness("backups:managed")
  expect(await invoke(id, { action: "save", policy: { schedule: {} } })).toBe("saved")
  expect(effects).toEqual(["request", "persist"])
})

it.each([true, false])("auth:signOut binds the reader removal before sign-out only when present (%s)", async present => {
  const calls: string[] = []
  const backupReader = { status: () => present, remove: () => calls.push("remove") }
  const { invoke } = harness("auth:signOut", {
    leaveAppSignIn: () => calls.push("leave"), auth: { signOut: async () => calls.push("out") },
    backupReader, health: { signedOut: () => calls.push("health") },
    operationAudit: () => {
      calls.push("bind")
      return (outcome: string) => { if (outcome === "succeeded") calls.push("record") }
    },
  })
  expect(await invoke(id)).toBeUndefined()
  expect(calls).toEqual(present ? ["bind", "leave", "out", "remove", "record", "health"] : ["leave", "out", "remove", "health"])
})

it("backupReader:remove binds before leaving app sign-in, deletes once and returns the new state", () => {
  const calls: string[] = []
  const { invoke, effects } = harness("backupReader:remove", {
    readerTenant: String, readerState: () => { calls.push("state"); return "removed" },
    leaveAppSignIn: () => calls.push("leave"),
    backupReader: { status: () => true, remove: () => calls.push("remove") },
    operationAudit: () => { calls.push("bind"); return (result: string) => calls.push(result) },
  })
  expect(invoke(id)).toBe("removed")
  expect(calls).toEqual(["bind", "leave", "started", "remove", "succeeded", "state"])
  expect(effects).toEqual(["license"])
})

it("license:releaseTenant keeps removal order and emits no schedule or reader change when absent", async () => {
  const calls: string[] = []
  const scheduler = { stored: () => [], remove: () => calls.push("remove") }
  const install = source.slice(source.indexOf("  scheduler.remove ="), source.indexOf("  appSignIn.enable ="))
  runInNewContext(stripTypeScriptTypes(install), {
    scheduler, auditedSetter: (remove: () => void, action: string, scope: (tenant: string) => string[]) => (tenant: string) => {
      if (scope(tenant).length) calls.push(action)
      remove()
    },
  })
  const { invoke, effects } = harness("license:releaseTenant", {
    scheduler, isTenantId: () => true,
    documentation: { scheduler: { remove: (tenant: string) => calls.push("reports-" + tenant) } },
    license: { releaseTenant: async () => calls.push("release") }, auth: { signOut: async () => calls.push("out") },
    backupReader: { status: () => null, remove: () => calls.push("clear") },
    health: { forget: () => calls.push("forget") }, operationAudit: () => calls.push("unexpected"),
  })
  expect(await invoke(id)).toBe("ok")
  expect(calls).toEqual(["remove", "reports-" + id, "release", "out", "clear", "forget"])
  expect(effects).toEqual(["begin", "status"])
})

it("records only activation when Replace license installs the first key", async () => {
  const actions: string[] = []
  const license = {
    hasInstalledKey: () => false, matchesInstalledKey: () => false,
    setKey: async (_key: string, _targets: string[]) => {},
    replaceKey: async (key: string, targets: string[]) => license.setKey(key, targets),
  }
  const install = source.slice(source.indexOf("  const activated = (id: string, key:"), source.indexOf('  handleTrusted("preferences:get"'))
  runInNewContext(stripTypeScriptTypes(install), {
    license, auditedSetter: (run: typeof license.setKey, action: string, scope: (key: string, ids: string[]) => string[]) =>
      (key: string, ids: string[]) => {
        if (scope(key, ids).length) actions.push(action)
        return run(key, ids)
      },
  })
  const { invoke } = harness("license:replaceKey", { license })
  expect(await invoke("fixture")).toBe("ok")
  expect(actions).toEqual(["Activate license"])
})

it.each([null, undefined, 2, 0])("only records a complete history copy with a confirmed empty queue (%s)", async auditPending => {
  const keys: string[] = []
  const messages: string[] = []
  const { invoke } = harness("backups:managed", {
    process: { platform: "win32", env: { ProgramData: "shared" } }, join: String,
    managed: { request: async () => ({ status: { account: "local", auditPending } }) },
    dialog: { showMessageBox: async (_: unknown, box: { detail: string }) => { messages.push(box.detail); return { response: 1 } } }, assertLocalFolderIdle: () => {}, importingArchive: false,
    localFolder: () => "folder", backupKeys: { existingKeyring: () => [] }, serviceCopyKey: () => "copy",
    copyVerifiedBackups: async () => ({ copied: 1, skipped: 1 }),
    appStore: { set: (key: string) => keys.push(key), delete: () => {} },
  })
  await invoke(id, { action: "history" })
  expect(keys.includes("copy")).toBe(auditPending === 0)
  if (auditPending) expect(messages.at(-1)).toContain("Recover waiting entries")
  if (auditPending == null) expect(messages.at(-1)).toContain("Refresh")
})
