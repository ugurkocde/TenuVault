import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Configuration } from "@azure/msal-node"
import type { LoopbackSignInRequest } from "../src/main/auth/loopback-sign-in"
import { readFileSync } from "node:fs"
import { transformSync } from "esbuild"
const mock = vi.hoisted(() => ({ signIn: vi.fn(), clear: vi.fn(), config: null as Configuration | null }))
vi.mock("@azure/msal-node", () => ({ PublicClientApplication: class { constructor(config: Configuration) { mock.config = config }; clearCache = mock.clear } }))
vi.mock("../src/main/auth/loopback-sign-in", () => ({ loopbackSignIn: mock.signIn }))
import { AddPermissionsFlow, PermissionsNotActiveError, permissionAdditionScopes, signInForPermissionAddition, verifyPermissionAdditionToken } from "../src/main/auth/add-permissions-flow"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { additionConnection, additionGraph } from "./fixtures/registration-additions"
const tenant = additionConnection.tenantId
const controllers: AddPermissionsFlow[] = []
beforeEach(() => { vi.clearAllMocks(); mock.signIn.mockResolvedValue({ accessToken: "ephemeral", account: additionConnection }) })
afterEach(() => { for (const flow of controllers.splice(0)) flow.cancel(tenant); vi.useRealTimers() })
function fixture() {
  const fake = additionGraph()
  const host = { fetch: fake.request, connection: vi.fn(async (_tenant: string, _restoring?: boolean) => structuredClone(additionConnection)), signIn: vi.fn(async () => "ephemeral"), refresh: vi.fn(async () => {}) }
  const flow = new AddPermissionsFlow(host); controllers.push(flow)
  return { flow, host, ...fake }
}
function token(claims: object) { return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature` }
// Execute the actual host wiring so tests cover both token acquisition boundaries in index.ts.
function connectedFlow(original: { accessToken: string; scopes: string[] }, refreshed: { accessToken: string; scopes: string[] } | (() => { accessToken: string; scopes: string[] }) = original, method = "ownApp") {
  const fake = additionGraph()
  const main = readFileSync(new URL("../src/main/index.ts", import.meta.url), "utf8")
  const source = main.slice(main.indexOf("  const permissionAdditions = new AddPermissionsFlow("), main.indexOf('  handleTrusted("services:previewAddition"'))
  const health = { check: vi.fn(async () => {}) }
  const auth = { getAccessToken: vi.fn(async (_tenant: string, _client: string, _scope: string, force?: boolean) => force ? (typeof refreshed === "function" ? refreshed() : refreshed) : original) }
  const mainWindow = { webContents: { send: vi.fn() } }
  const signIn = vi.fn(async () => "ephemeral")
  const additionPermissions = vi.fn((_settings: unknown, _restoring?: boolean) => additionConnection.allowed)
  const caps = new ConnectionCapabilities(() => ({ version: 1, origin: "wizard", method: "ownApp", clientId: additionConnection.clientId, createdAt: "", updatedAt: "" }))
  const bridgedFetch = createBridgedFetch({
    dispatch: vi.fn(), getDelegatedToken: vi.fn(), fetch: fake.request,
    authorizeRequest: (url, input, init, tenant) => caps.authorizeRequest(url, input, init, tenant),
  })
  const context = { AddPermissionsFlow, permissionAdditionScopes, verifyPermissionAdditionToken, bridgedFetch, chromiumFetch: vi.fn(),
    connections: { get: () => ({ method }) }, capabilities: { requireWrite: () => undefined }, connectedTenant: () => tenant, accounts: new Map([[tenant, additionConnection]]), tenantProfile: () => additionConnection,
    moduleSettings: { get: () => ({}) }, additionPermissions, auth,
    RESOURCE_SCOPES: { graph: "https://graph.microsoft.com/.default" }, signInForPermissionAddition: signIn, shell: {}, health, mainWindow }
  const flow: AddPermissionsFlow = new Function(...Object.keys(context), `${transformSync(source, { loader: "ts" }).code}\nreturn permissionAdditions`)(...Object.values(context))
  controllers.push(flow)
  return { flow, auth, health, signIn, additionPermissions, mainWindow, ...fake }
}
it("directs shared sign-in to its own consent flow before acquiring any setup token", async () => {
  const { flow, writes, auth, signIn } = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: [] }, undefined, "tenuvaultApp")
  await expect(flow.preview(tenant, ["Policy.Read.All"])).rejects.toThrow("Review the TenuVault app permissions in Settings > Sign-in.")
  expect(auth.getAccessToken).not.toHaveBeenCalled()
  expect(signIn).not.toHaveBeenCalled()
  expect(writes).toEqual([])
})

it.each([{ scopes: ["https://graph.microsoft.com/User.Read"] }, { scopes: ["https://graph.microsoft.com/.default", "openid", "profile"] }])("reads connected and refreshed delegated claims instead of MSAL response scopes $scopes", async ({ scopes }) => {
  const { flow, writes, auth, health } = connectedFlow(
    { accessToken: token({ scp: "user.read" }), scopes },
    { accessToken: token({ scp: "USER.READ policy.read.all" }), scopes },
  )
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  expect(preview.consent).toEqual(["Policy.Read.All"])
  expect((await flow.confirm(tenant, preview.id)).state).toBe("complete")
  expect(writes).toHaveLength(2)
  expect(auth.getAccessToken).toHaveBeenLastCalledWith(tenant, additionConnection.clientId, "https://graph.microsoft.com/.default", true)
  expect(health.check).toHaveBeenCalledWith(tenant, "again")
})
it("waits for Microsoft and reports added when the scopes appear in the second fresh token", async () => {
  vi.useFakeTimers()
  let refreshes = 0
  const { flow, auth, health, mainWindow, writes } = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: [] },
    () => ({ accessToken: token({ scp: ++refreshes === 1 ? "User.Read" : "User.Read Policy.Read.All" }), scopes: [] }))
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  const pending = flow.confirm(tenant, preview.id)
  await vi.advanceTimersByTimeAsync(0)
  expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith("services:additionWaiting", tenant)
  expect(health.check).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2_000)
  const result = await pending
  expect(result.state).toBe("complete")
  expect(result.notActive).toBeUndefined()
  expect(result.message).toBe("The approved permissions are declared and consented.")
  expect(refreshes).toBe(2)
  expect(auth.getAccessToken.mock.calls.filter(([, , , force]) => force === true)).toHaveLength(2)
  expect(health.check).toHaveBeenCalledExactlyOnceWith(tenant, "again")
  expect(writes).toHaveLength(2)
})
it("says Microsoft may still be applying the change when fresh tokens lack the scopes after the window, and Check again only reads", async () => {
  vi.useFakeTimers()
  let active = false
  const { flow, auth, health, writes } = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: ["User.Read", "Policy.Read.All"] },
    () => ({ accessToken: token({ scp: active ? "User.Read Policy.Read.All" : "User.Read" }), scopes: [] }))
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  const started = Date.now()
  let finished = 0
  const pending = flow.confirm(tenant, preview.id).finally(() => { finished = Date.now() })
  await vi.advanceTimersByTimeAsync(120_000)
  const result = await pending
  const fresh = () => auth.getAccessToken.mock.calls.filter(([, , , force]) => force === true).length
  expect(fresh()).toBe(7)
  // The token never had the scopes, so health ran only once, at the timeout, to bring the Services card up to date.
  expect(health.check).toHaveBeenCalledExactlyOnceWith(tenant, "again")
  expect(finished - started).toBeGreaterThan(50_000)
  expect(finished - started).toBeLessThanOrEqual(60_000)
  expect(result.state).toBe("partial")
  expect(result.notActive).toEqual(["Policy.Read.All"])
  expect(result.missingDeclarations).toEqual([])
  expect(result.missingConsent).toEqual([])
  expect(result.message).toContain("Both changes were saved")
  expect(result.message).toContain("Microsoft may still be applying the change")
  expect(result.message).toContain("Nothing failed")
  expect(result.message).toContain("Check again")
  expect(result.message).not.toMatch(/did not complete|did not return|Only part/)
  expect(writes).toHaveLength(2)
  expect((await flow.recheck(tenant)).notActive).toEqual(["Policy.Read.All"])
  active = true
  const again = await flow.recheck(tenant)
  expect(again.state).toBe("complete")
  expect(again.notActive).toBeUndefined()
  expect(fresh()).toBe(9)
  expect(writes).toHaveLength(2)
  await expect(flow.recheck(tenant)).rejects.toThrow("expired")
})
it("stops waiting and issues no further token requests once the dialog is closed, and keeps the change for Check again", async () => {
  vi.useFakeTimers()
  const { flow, auth, health, mainWindow, writes } = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: [] },
    () => ({ accessToken: token({ scp: "User.Read" }), scopes: [] }))
  const fresh = () => auth.getAccessToken.mock.calls.filter(([, , , force]) => force === true).length
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  const pending = flow.confirm(tenant, preview.id)
  await vi.advanceTimersByTimeAsync(0)
  expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith("services:additionWaiting", tenant)
  expect(fresh()).toBe(1)
  flow.cancel(tenant.toUpperCase())
  const result = await pending
  // Only the expiry of the unverified change is left: the retry timer was cleared.
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fresh()).toBe(1)
  expect(health.check).not.toHaveBeenCalled()
  expect(writes).toHaveLength(2)
  expect(result.notActive).toEqual(["Policy.Read.All"])
  vi.useRealTimers()
  expect((await flow.recheck(tenant)).notActive).toEqual(["Policy.Read.All"])
  expect(fresh()).toBe(2)
})
it("says Check again could not check access on a network failure, and keeps the last known missing scopes", async () => {
  vi.useFakeTimers()
  let mode: "missing" | "offline" | "active" = "missing"
  const { flow, writes } = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: [] }, () => {
    if (mode === "offline") throw new Error("fetch failed")
    return { accessToken: token({ scp: mode === "active" ? "User.Read Policy.Read.All" : "User.Read" }), scopes: [] }
  })
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  const pending = flow.confirm(tenant, preview.id)
  await vi.advanceTimersByTimeAsync(120_000)
  expect((await pending).notActive).toEqual(["Policy.Read.All"])
  mode = "offline"
  await expect(flow.recheck(tenant)).rejects.toThrow("Could not check access: fetch failed. Try Check again.")
  mode = "active"
  const again = await flow.recheck(tenant)
  expect(again.state).toBe("complete")
  expect(again.notActive).toBeUndefined()
  expect(writes).toHaveLength(2)
})
it("reports a failed write as partly added without waiting for Microsoft", async () => {
  vi.useFakeTimers()
  const { flow, host, state, writes } = fixture()
  const waiting = vi.fn()
  Object.assign(host, { waiting })
  host.refresh.mockRejectedValue(new PermissionsNotActiveError(["Policy.Read.All"]))
  state.failure = "/beta/oauth2PermissionGrants/grant-id"
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  const pending = flow.confirm(tenant, preview.id)
  // The write read-back has its own short replication waits; nothing else may wait.
  await vi.advanceTimersByTimeAsync(120_000)
  const result = await pending
  expect(writes).toHaveLength(2)
  expect(result.state).toBe("partial")
  expect(result.notActive).toBeUndefined()
  expect(result.missingConsent).toEqual(["Policy.Read.All"])
  expect(result.message).toContain("Only part of the approved change could be verified")
  expect(result.message).not.toContain("Microsoft may still be applying")
  expect(host.refresh).toHaveBeenCalledOnce()
  expect(waiting).not.toHaveBeenCalled()
  await expect(flow.recheck(tenant)).rejects.toThrow("expired")
})
it.each([token({ roles: ["User.Read", "Policy.Read.All"] }), "unreadable", token({})])("refuses unreadable or application claims at both connected token boundaries", async accessToken => {
  const invalid = { accessToken, scopes: ["User.Read", "Policy.Read.All"] }
  const previewHost = connectedFlow(invalid)
  await expect(previewHost.flow.preview(tenant, ["Policy.Read.All"])).rejects.toThrow("delegated Graph account")
  expect(previewHost.signIn).not.toHaveBeenCalled()
  expect(previewHost.writes).toEqual([])
  const refreshHost = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: [] }, invalid)
  const preview = await refreshHost.flow.preview(tenant, ["Policy.Read.All"])
  const result = await refreshHost.flow.confirm(tenant, preview.id)
  expect(result.state).toBe("partial")
  expect(result.message).toContain("delegated Graph account")
})
it("uses the exact setup-only scopes in an ephemeral Microsoft client with a tenant and account hint", async () => {
  const browser = vi.fn(async () => {})
  mock.signIn.mockImplementation(async (request: LoopbackSignInRequest) => {
    expect(request.loginHint).toBe(additionConnection.username)
    expect(request.scopes).toEqual(["https://graph.microsoft.com/Application.ReadWrite.All", "https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All"])
    await request.openBrowser("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize")
    return { account: additionConnection, accessToken: "ephemeral" }
  })
  expect(await signInForPermissionAddition(additionConnection, fetch, browser, new AbortController().signal)).toBe("ephemeral")
  expect(mock.config?.auth).toEqual({ clientId: "14d82eec-204b-4c2f-b7e8-296a70dab67e", authority: `https://login.microsoftonline.com/${tenant}` })
  expect(mock.config).not.toHaveProperty("cache")
  expect(mock.clear).toHaveBeenCalledOnce()
  expect(browser).toHaveBeenCalledOnce()
})
it.each(["tenantId", "username", "homeAccountId"])("rejects another %s after setup sign-in", async field => {
  mock.signIn.mockResolvedValue({ accessToken: "ephemeral", account: { ...additionConnection, [field]: "different" } })
  await expect(signInForPermissionAddition(additionConnection, fetch, async () => {}, new AbortController().signal)).rejects.toThrow("same tenant and account")
  expect(mock.clear).toHaveBeenCalledOnce()
})
it("refuses non-Microsoft browser addresses and clears privileged cache on failure", async () => {
  mock.signIn.mockImplementation((request: LoopbackSignInRequest) => request.openBrowser("https://elsewhere.test"))
  await expect(signInForPermissionAddition(additionConnection, fetch, async () => {}, new AbortController().signal)).rejects.toThrow("unexpected sign-in address")
  expect(mock.clear).toHaveBeenCalledOnce()
})
it("keeps the preview server-side and refreshes health after verified changes", async () => {
  const { flow, host } = fixture()
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  expect(JSON.stringify(preview)).not.toContain("ephemeral")
  const result = await flow.confirm(tenant, preview.id)
  expect(result.state).toBe("complete")
  expect(host.refresh).toHaveBeenCalledWith(additionConnection, ["Policy.Read.All"])
  await expect(flow.confirm(tenant, preview.id)).rejects.toThrow("expired")
})
it("reports refresh failures as partial with an escape route", async () => {
  const { flow, host } = fixture()
  host.refresh.mockRejectedValue(new Error("The refreshed token still lacks Policy.Read.All."))
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  const result = await flow.confirm(tenant, preview.id)
  expect(result.state).toBe("partial")
  expect(result.message).toContain("sign in again")
  expect(result.message).toContain("Policy.Read.All")
})
it("does not refresh when state changed since preview", async () => {
  const { flow, host, state } = fixture()
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  state.grants[0]!.scope += " Other.Read"
  expect((await flow.confirm(tenant, preview.id)).state).toBe("changed")
  expect(host.refresh).not.toHaveBeenCalled()
})
it.each(["preview", "confirm"])("refuses a connection change during %s", async phase => {
  const { flow, host, writes } = fixture()
  if (phase === "preview") host.connection.mockResolvedValueOnce(additionConnection).mockResolvedValue({ ...additionConnection, username: "other" })
  if (phase === "preview") await expect(flow.preview(tenant, ["Policy.Read.All"])).rejects.toThrow("changed")
  else {
    const preview = await flow.preview(tenant, ["Policy.Read.All"])
    host.connection.mockResolvedValue({ ...additionConnection, allowed: [] })
    await expect(flow.confirm(tenant, preview.id)).rejects.toThrow("changed")
  }
  expect(writes).toEqual([])
})
it("cancels a preview, rejects a forged receipt and expires privileged sessions", async () => {
  vi.useFakeTimers()
  const { flow } = fixture()
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  await expect(flow.confirm(tenant, "forged")).rejects.toThrow("expired")
  flow.cancel(tenant)
  await expect(flow.confirm(tenant, preview.id)).rejects.toThrow("expired")
  const next = await flow.preview(tenant, ["Policy.Read.All"])
  await vi.advanceTimersByTimeAsync(600_000)
  await expect(flow.confirm(tenant, next.id)).rejects.toThrow("expired")
})
it("cancels a pending sign-in and rejects parallel previews", async () => {
  const { flow, host } = fixture()
  let finish!: (token: string) => void
  host.signIn.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const pending = flow.preview(tenant, ["Policy.Read.All"])
  await vi.waitFor(() => expect(host.signIn).toHaveBeenCalled())
  await expect(flow.preview(tenant, ["Policy.Read.All"])).rejects.toThrow("already running")
  flow.cancel(tenant); finish("ephemeral")
  await expect(pending).rejects.toThrow()
})
it.each([{ tenantId: "bad", names: ["Policy.Read.All"] }, { tenantId: tenant, names: [] }, { tenantId: tenant, names: [7] }, { tenantId: tenant, names: ["Directory.ReadWrite.All"] }])("rejects invalid or unchosen inputs before sign-in", async ({ tenantId, names }) => {
  const { flow, host, writes } = fixture()
  await expect(flow.preview(tenantId, names)).rejects.toThrow("Choose")
  expect(host.signIn).not.toHaveBeenCalled()
  expect(writes).toEqual([])
})
it("refreshes after declarations were saved but a later consent change stopped the flow", async () => {
  const { flow, host, state, writes } = fixture()
  const preview = await flow.preview(tenant, ["Policy.Read.All"])
  let checks = 0
  host.connection.mockImplementation(async () => {
    if (++checks === 3) state.grants[0]!.scope = "User.Read Concurrent.Read"
    return structuredClone(additionConnection)
  })
  const result = await flow.confirm(tenant, preview.id)
  expect(result.state).toBe("changed")
  expect(result.message).toContain("Declarations were written")
  expect(writes).toHaveLength(1)
  expect(host.refresh).toHaveBeenCalledWith(additionConnection, ["Policy.Read.All"])
})
it("lets a request from a restore name restore permissions, for its preview and its confirmation", async () => {
  const { flow, host, writes } = fixture()
  // A registration at backup access: Policy.Read.All stands in for a restore permission it may add only from a restore.
  host.connection.mockImplementation(async (_tenant: string, restoring?: boolean) => ({ ...structuredClone(additionConnection), allowed: restoring ? ["Policy.Read.All", "Group.Read.All"] : ["Group.Read.All"] }))
  await expect(flow.preview(tenant, ["Policy.Read.All"])).rejects.toThrow("Choose permissions from the current services and access levels.")
  expect(host.signIn).not.toHaveBeenCalled()
  const preview = await flow.preview(tenant, ["Policy.Read.All"], true)
  expect(preview.consent).toEqual(["Policy.Read.All"])
  expect((await flow.confirm(tenant, preview.id)).state).toBe("complete")
  expect(host.connection.mock.calls.slice(1).every(([, restoring]) => restoring === true)).toBe(true)
  expect(writes).toHaveLength(2)
})
it("asks the main process for the restore permissions only when the request comes from a restore", async () => {
  const { flow, additionPermissions } = connectedFlow({ accessToken: token({ scp: "User.Read" }), scopes: [] })
  await flow.preview(tenant, ["Policy.Read.All"])
  expect(additionPermissions.mock.calls.map(([, restoring]) => restoring)).toEqual([false, false])
  flow.cancel(tenant)
  additionPermissions.mockClear()
  await flow.preview(tenant, ["Policy.Read.All"], true)
  expect(additionPermissions.mock.calls.map(([, restoring]) => restoring)).toEqual([true, true])
})
