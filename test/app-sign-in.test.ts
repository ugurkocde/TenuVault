import { describe, expect, it, vi } from "vitest"
import { AppSignIn } from "../src/main/auth/app-sign-in"
import { ADMIN_SESSION_MINUTES, administratorTargets, prefersAdministrator } from "../src/shared/app-sign-in"

const A = "11111111-1111-1111-1111-111111111111"
const B = "22222222-2222-2222-2222-222222222222"
const MINUTE = 60_000

function setup(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  const signedIn = new Map<string, { username: string }>()
  let now = 0
  let ready = true
  const signOut = vi.fn(async (tenant: string) => { signedIn.delete(tenant) })
  const changed = vi.fn()
  const appSignIn = new AppSignIn({
    store: { get: (key) => values.get(key) ?? null, set: (key, value) => { values.set(key, value) }, delete: (key) => { values.delete(key) }, keys: () => [...values.keys()] },
    ready: () => ready, account: (tenant) => signedIn.get(tenant) ?? null, signOut, changed, now: () => now,
  })
  return { appSignIn, signedIn, signOut, changed, values, pass: (minutes: number) => { now += minutes * MINUTE }, setReady: (value: boolean) => { ready = value } }
}
const admin = { username: "admin@contoso.test" }

describe("app sign-in", () => {
  it("ends the admin's session when it is turned on", async () => {
    const { appSignIn, signedIn, signOut } = setup()
    signedIn.set(A, admin)
    await appSignIn.enable(A)
    expect(signOut).toHaveBeenCalledExactlyOnceWith(A)
    expect(appSignIn.active(A)).toBe(true)
    expect(appSignIn.active(B)).toBe(false)
  })

  it("cannot be turned on without a usable Backup Reader, and hands reading back when it stops being usable", async () => {
    const { appSignIn, setReady } = setup()
    setReady(false)
    await expect(appSignIn.enable(A)).rejects.toThrow("Verify the Backup Reader")
    expect(appSignIn.enabled(A)).toBe(false)
    setReady(true)
    await appSignIn.enable(A)
    setReady(false)
    expect(appSignIn.state(A)).toMatchObject({ enabled: true, active: false, ready: false })
  })

  it("ends an admin's sign-in after its time, counted from its last use", async () => {
    const { appSignIn, signedIn, signOut, pass } = setup()
    await appSignIn.enable(A)
    signedIn.set(A, admin)
    await appSignIn.sweep()
    pass(ADMIN_SESSION_MINUTES - 1)
    appSignIn.used(A)
    pass(ADMIN_SESSION_MINUTES - 1)
    await appSignIn.sweep()
    expect(signOut).not.toHaveBeenCalled()
    pass(1)
    await appSignIn.sweep()
    expect(signOut).toHaveBeenCalledExactlyOnceWith(A)
  })

  it("never ends it while a change runs, and gives the full time again after it", async () => {
    const { appSignIn, signedIn, signOut, pass } = setup()
    await appSignIn.enable(A)
    signedIn.set(A, admin)
    const first = appSignIn.hold([A]), second = appSignIn.hold([A])
    await appSignIn.sweep()
    pass(120)
    first()
    first()
    pass(120)
    await appSignIn.sweep()
    expect(signOut).not.toHaveBeenCalled()
    second()
    pass(ADMIN_SESSION_MINUTES - 1)
    await appSignIn.sweep()
    expect(signOut).not.toHaveBeenCalled()
    pass(1)
    await appSignIn.sweep()
    expect(signOut).toHaveBeenCalledOnce()
  })

  it("does not end the administrator's sign-in while a change runs", async () => {
    const { appSignIn, signedIn, signOut, changed } = setup()
    await appSignIn.enable(A)
    signedIn.set(A, admin)
    changed.mockClear()
    const release = appSignIn.hold([A])
    expect(changed).toHaveBeenCalledExactlyOnceWith(A)
    await appSignIn.end(A)
    expect(signOut).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalledOnce()
    expect(appSignIn.state(A).changing).toBe(true)
    appSignIn.disable(A)
    await appSignIn.enable(A)
    expect(signOut).not.toHaveBeenCalled()
    changed.mockClear()
    release()
    expect(changed).toHaveBeenCalledExactlyOnceWith(A)
    expect(appSignIn.state(A).changing).toBe(false)
    await appSignIn.end(A)
    expect(signOut).toHaveBeenCalledExactlyOnceWith(A)
  })

  it("never keeps a hold when the window cannot be told about it", async () => {
    const { appSignIn, signedIn, signOut, changed } = setup()
    await appSignIn.enable(A)
    signedIn.set(A, admin)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    changed.mockImplementation(() => { throw new Error("window closed") })
    const release = appSignIn.hold([A])
    expect(() => release()).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
    changed.mockReset()
    expect(appSignIn.changing(A)).toBe(false)
    await appSignIn.end(A)
    expect(signOut).toHaveBeenCalledExactlyOnceWith(A)
  })

  it("ends a sign-in left by a closed TenuVault at the start, and leaves other tenants alone", async () => {
    const { appSignIn, signedIn, signOut } = setup({ [`auth.appSignIn.${A}`]: "on" })
    signedIn.set(A, admin)
    signedIn.set(B, admin)
    await appSignIn.start()
    expect(signOut).toHaveBeenCalledExactlyOnceWith(A)
  })

  it("keeps the admin's sign-in once it is turned off", async () => {
    const { appSignIn, signedIn, signOut, pass } = setup()
    await appSignIn.enable(A)
    signedIn.set(A, admin)
    appSignIn.disable(A)
    pass(600)
    await appSignIn.sweep()
    expect(signOut).not.toHaveBeenCalled()
    expect(appSignIn.state(A).administrator).toBeNull()
  })
})

describe("what needs an administrator", () => {
  it.each([
    ["/api/restore-backup", { tenantId: A }, [A]],
    ["/api/restore-backup", { tenantId: A, targetTenants: [{ tenantId: B }] }, [B]],
    ["/api/revert-policy", { tenantId: A, action: "revert" }, [A]],
    ["/api/restore-directory", { tenantId: A, action: "preview" }, [A]],
    ["/api/promotion", { tenantId: A, action: "apply" }, [A]],
    ["/api/oib", { tenantId: A, action: "oib-deploy" }, [A]],
    ["/api/audit/cleanup", { tenantId: A }, [A]],
    ["/api/audit/logs", { tenantId: A, acceptGaps: ["gap"] }, [A]],
    ["/api/audit/logs", { tenantId: A }, []],
    ["/api/notifications", { tenantId: A, action: "watcher-deploy-start" }, [A]],
    ["/api/notifications", { tenantId: A, action: "push-watcher-alerts" }, [A]],
    ["/api/notifications", { tenantId: A, action: "revoke-pause-watcher" }, [A]],
    ["/api/notifications", { tenantId: A, action: "update-audit-watch" }, [A]],
    ["/api/notifications", { tenantId: A, action: "revoke-audit-watch" }, [A]],
    ["/api/notifications", { tenantId: A, action: "get-watcher-deploy" }, []],
    ["/api/notifications", { tenantId: A, action: "list-watcher-alerts" }, []],
    ["/api/notifications", { tenantId: A, action: "export-watcher-alerts" }, []],
    ["/api/notifications", { tenantId: A, action: "list" }, []],
    ["/api/backup/start", { tenantId: A }, []],
    ["/api/detect-drifts", { tenantId: A }, []],
    ["/api/list-backups", { tenantId: A }, []],
    ["/api/restore-preview", { tenantId: A }, []],
  ])("%s %o", (path, body, expected) => {
    expect(administratorTargets(path, body)).toEqual(expected)
  })

  it("prefers the admin for a preview without asking for one", () => {
    expect(prefersAdministrator("/api/restore-preview")).toBe(true)
    expect(prefersAdministrator("/api/detect-drifts")).toBe(false)
  })
})
