import { request } from "node:http"
import { randomBytes } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { buildConsentUrl, consentIssue, HANDOFF_REDIRECT, NOT_ACTIVE_ISSUE, PackConsentFlow, parseConsentCallback } from "../src/main/auth/pack-consent"
import { CONSENT_WAIT, grantNotActive, PermissionsNotActiveError, waitForGrant } from "../src/main/auth/grant-wait"
import { PACK_CONSENT_ERRORS } from "../src/shared/pack-consent"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { servicePack, tenantPermissionPacks, type PermissionPack } from "../src/shared/services/permission-packs"

const TENANT = "aaaaaaaa-1111-1111-1111-111111111111"
const ANOTHER = "bbbbbbbb-1111-1111-1111-111111111111"
const state = randomBytes(32).toString("base64url")
const pack = servicePack("intune", "backup")
const reply = (extra: Record<string, string> = {}) => new URLSearchParams({ state, tenant: TENANT, admin_consent: "True", ...extra })

describe("admin consent", () => {
  it("uses the tenant, fixed public client, explicit resource scopes, registered redirect and state", () => {
    const url = new URL(buildConsentUrl(TENANT, pack, "http://localhost:45000", state))
    expect(url.origin + url.pathname).toBe(`https://login.microsoftonline.com/${TENANT}/v2.0/adminconsent`)
    expect(url.searchParams.get("client_id")).toBe(TENUVAULT_CLIENT_ID)
    expect(url.searchParams.get("state")).toBe(state)
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:45000")
    expect(url.searchParams.get("scope")).toBe(pack.scopes.map(scope => `https://graph.microsoft.com/${scope}`).join(" "))
    const resources = tenantPermissionPacks({}, { azure: true, audit: false })
    const storage = resources.find(pack => pack.resource === "storage")!
    const management = resources.find(pack => pack.resource === "management")!
    expect(new URL(buildConsentUrl(TENANT, management, HANDOFF_REDIRECT, state)).searchParams.get("scope")).toBe("https://management.azure.com//user_impersonation")
    expect(new URL(buildConsentUrl(TENANT, storage, HANDOFF_REDIRECT, state)).searchParams.get("scope")).toBe("https://storage.azure.com/user_impersonation")
    expect(() => buildConsentUrl("organizations", pack, HANDOFF_REDIRECT, state)).toThrow()
    const onboarding = new URL(buildConsentUrl("organizations", { ...pack, id: "onboarding-backup" }, HANDOFF_REDIRECT, state))
    expect(onboarding.pathname).toBe("/organizations/v2.0/adminconsent")
    expect(parseConsentCallback(reply({ tenant: ANOTHER }), "organizations", state)).toMatchObject({ status: "received" })
    expect(parseConsentCallback(reply({ tenant: "organizations" }), "organizations", state)).toMatchObject({ status: "error" })
    expect(() => buildConsentUrl(TENANT, pack, "https://example.test", state)).toThrow()
    expect(() => buildConsentUrl(TENANT, pack, "http://localhost:99999", state)).toThrow()
    expect(() => buildConsentUrl(TENANT, pack, HANDOFF_REDIRECT, "")).toThrow()
  })

  it("validates state and tenant and treats the scope as a browser receipt", () => {
    expect(parseConsentCallback(reply({ scope: "User.Read Organization.Read.All" }), TENANT, state)).toEqual({ status: "received", scopes: ["User.Read", "Organization.Read.All"] })
    expect(parseConsentCallback(reply({ state: "tampered" }), TENANT, state)).toMatchObject({ status: "error", issue: { code: "invalid_callback" } })
    expect(parseConsentCallback(reply({ tenant: ANOTHER }), TENANT, state)).toMatchObject({ status: "error", issue: { code: "wrong_tenant" } })
    const duplicate = reply()
    duplicate.append("state", state)
    expect(parseConsentCallback(duplicate, TENANT, state)).toMatchObject({ status: "error", issue: { code: "invalid_callback" } })
    expect(parseConsentCallback(reply({ admin_consent: "False" }), TENANT, state)).toMatchObject({ status: "error" })
  })

  it.each(Object.entries(PACK_CONSENT_ERRORS))("gives an actionable next step for %s", (code, message) => {
    const description = code === "graph_forbidden" ? "Graph status 403" : code === "intune_unlicensed" ? "Intune tenant is not licensed" : code
    expect(consentIssue(description)).toEqual({ code, message })
    expect(parseConsentCallback(reply({ error: "consent_required", error_description: description }), TENANT, state))
      .toEqual({ status: "error", issue: { code, message } })
  })

  it("accepts error callbacks without a tenant and never returns the raw description", () => {
    const example = new URLSearchParams({ state, error: "access_denied", error_description: "AADSTS65004 account@example.test" })
    const response = parseConsentCallback(example, TENANT, state)
    expect(response).toMatchObject({ status: "error", issue: { code: "AADSTS65004" } })
    expect(JSON.stringify(response)).not.toContain("account@example.test")
  })

  it("opens the local listener and ignores invalid or wrong-tenant browser responses", async () => {
    const statuses: number[] = []
    const openBrowser = async (url: string) => {
      const params = new URL(url).searchParams
      const redirect = new URL(params.get("redirect_uri")!)
      expect(redirect.hostname).toBe("localhost")
      const callback = (query: URLSearchParams, host: string) => new Promise<number>((resolve, reject) => {
        request({ hostname: "127.0.0.1", port: redirect.port, path: `/?${query}`, headers: { Host: host } }, response => {
          response.resume()
          resolve(response.statusCode!)
        }).on("error", reject).end()
      })
      const valid = reply({ state: params.get("state")!, scope: "User.Read" })
      for (const paramsOfReply of [
        reply({ state: "wrong" }),
        reply({ state: params.get("state")!, tenant: ANOTHER }),
      ]) statuses.push(await callback(paramsOfReply, redirect.host))
      for (const host of [`foreign.example.test:${redirect.port}`, "localhost:0", redirect.host]) {
        statuses.push(await callback(valid, host))
        if (statuses.at(-1) === 200) break
      }
    }
    const flow = new PackConsentFlow({ plan: async () => [pack], openBrowser, signInForPack: async () => undefined })
    await expect(flow.act(TENANT, pack.id, "open")).resolves.toEqual({ status: "received" })
    expect(statuses).toEqual([400, 400, 400, 400, 200])
  })

  it("hands off one named pack and stays waiting until a fresh pack check succeeds", async () => {
    const openBrowser = vi.fn(async () => undefined)
    const signInForPack = vi.fn<(_tenant: string, _pack: PermissionPack, _check: boolean) => Promise<void>>()
      .mockRejectedValueOnce(new Error("AADSTS90095"))
      .mockRejectedValueOnce(new Error("AADSTS65001"))
      .mockResolvedValueOnce(undefined)
    const flow = new PackConsentFlow({ plan: async () => [pack], openBrowser, signInForPack })
    const handoff = await flow.act(TENANT, pack.id, "handoff")
    expect(handoff).toMatchObject({ status: "handoff", message: expect.stringContaining(pack.label) })
    expect(openBrowser).not.toHaveBeenCalled()
    await expect(flow.act(TENANT, "entra-privileged", "handoff")).resolves.toMatchObject({ status: "error" })
    await expect(flow.act(TENANT, pack.id, "request")).resolves.toMatchObject({ status: "waiting", issue: { code: "AADSTS90095" } })
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toMatchObject({ status: "waiting", issue: { code: "AADSTS65001" } })
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toEqual({ status: "verified" })
    expect(signInForPack.mock.calls).toEqual([[TENANT, pack, false], [TENANT, pack, true], [TENANT, pack, true]])
  })
})

describe("check again after a confirmed consent", () => {
  /** Answers Microsoft's admin consent page with a confirmation, like the browser does. */
  const approve = async (url: string) => {
    const params = new URL(url).searchParams
    const redirect = new URL(params.get("redirect_uri")!)
    await new Promise<void>((resolve, reject) => {
      request({ hostname: "127.0.0.1", port: redirect.port, path: `/?${reply({ state: params.get("state")! })}`, headers: { Host: redirect.host } }, response => {
        response.resume()
        resolve()
      }).on("error", reject).end()
    })
  }
  const notActive = () => Object.assign(new Error("Intune restore approval is still needed. (AADSTS65001)"), { code: "AADSTS65001" })
  const flowWith = (signInForPack: (tenant: string, pack: PermissionPack, check: boolean) => Promise<void>, recheck: (tenant: string, pack: PermissionPack) => Promise<void>) => {
    let now = 0
    const flow = new PackConsentFlow({ plan: async () => [pack], openBrowser: approve, signInForPack, recheck, now: () => now })
    return { flow, advance: async (ms: number) => { now += ms; await vi.advanceTimersByTimeAsync(ms) } }
  }

  it("keeps checking silently until Microsoft applies the new grant", async () => {
    const signInForPack = vi.fn(async () => { throw notActive() })
    const recheck = vi.fn<(tenant: string, pack: PermissionPack) => Promise<void>>().mockRejectedValueOnce(notActive()).mockRejectedValueOnce(notActive()).mockResolvedValueOnce(undefined)
    const { flow, advance } = flowWith(signInForPack, recheck)
    await expect(flow.act(TENANT, pack.id, "open")).resolves.toEqual({ status: "received" })
    vi.useFakeTimers()
    try {
      const check = flow.act(TENANT, pack.id, "check")
      await advance(2_000)
      await advance(4_000)
      await advance(8_000)
      await expect(check).resolves.toEqual({ status: "verified" })
      // A known account can verify approval without opening a browser.
      expect(signInForPack).not.toHaveBeenCalled()
      expect(recheck).toHaveBeenCalledTimes(3)
      expect(recheck).toHaveBeenCalledWith(TENANT, pack)
    } finally { vi.useRealTimers() }
  })

  it("polls silently after an explicit sign-in if Microsoft is still applying the approved grant", async () => {
    const browser = vi.fn(async () => { throw notActive() })
    const silent = vi.fn(async () => undefined)
    const { flow, advance } = flowWith(browser, silent)
    await flow.act(TENANT, pack.id, "open")
    vi.useFakeTimers()
    try {
      const result = flow.act(TENANT, pack.id, "request")
      await advance(2_000)
      await expect(result).resolves.toEqual({ status: "verified" })
      expect(browser).toHaveBeenCalledExactlyOnceWith(TENANT, pack, false)
      expect(silent).toHaveBeenCalledExactlyOnceWith(TENANT, pack)
    } finally { vi.useRealTimers() }
  })

  it("covers about 3 minutes, then says the permissions are added but not active yet", async () => {
    const recheck = vi.fn(async () => { throw notActive() })
    const { flow, advance } = flowWith(async () => { throw notActive() }, recheck)
    await flow.act(TENANT, pack.id, "open")
    vi.useFakeTimers()
    try {
      const check = flow.act(TENANT, pack.id, "check")
      for (let second = 0; second < 200; second++) await advance(1_000)
      await expect(check).resolves.toEqual({ status: "waiting", issue: NOT_ACTIVE_ISSUE })
      // The last request starts after the 2.5 minutes the lab needed.
      expect(recheck).toHaveBeenCalledTimes(10)
      expect(CONSENT_WAIT.delays.slice(0, 9).reduce((a, b) => a + b, 0)).toBeGreaterThan(150_000)
    } finally { vi.useRealTimers() }
  })

  it("stops at Cancel and keeps the not active yet state", async () => {
    const recheck = vi.fn(async () => { throw notActive() })
    const { flow, advance } = flowWith(async () => { throw notActive() }, recheck)
    await flow.act(TENANT, pack.id, "open")
    vi.useFakeTimers()
    try {
      const check = flow.act(TENANT, pack.id, "check")
      await advance(2_000)
      expect(flow.cancel()).toBe(true)
      await expect(check).resolves.toEqual({ status: "waiting", issue: NOT_ACTIVE_ISSUE })
      await advance(60_000)
      expect(recheck).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it("checks once without a confirmed consent and never retries other failures", async () => {
    const recheck = vi.fn(async () => { throw notActive() })
    const { flow } = flowWith(async () => { throw notActive() }, recheck)
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toMatchObject({ status: "waiting", issue: { code: "AADSTS65001" } })
    expect(recheck).toHaveBeenCalledOnce()
    const signInRequired = async () => { throw Object.assign(new Error("Sign in again."), { code: "sign_in_required" }) }
    const browser = vi.fn(signInRequired)
    const failing = flowWith(browser, signInRequired)
    await failing.flow.act(TENANT, pack.id, "open")
    await expect(failing.flow.act(TENANT, pack.id, "check")).resolves.toMatchObject({ status: "waiting", issue: { code: "sign_in_required" } })
    expect(browser).toHaveBeenCalledExactlyOnceWith(TENANT, pack, true)
  })

  it("waits the same way for restore access, which checks with silent tokens only", async () => {
    const restore = servicePack("intune", "restore")
    const flow = new PackConsentFlow({ plan: async () => [restore], openBrowser: approve, signInForPack: async () => undefined })
    await expect(flow.act(TENANT, restore.id, "open", async () => [restore])).resolves.toEqual({ status: "received" })
    const failed = () => ({ status: "waiting" as const, issue: { code: "approval_pending", message: "Restore permissions could not be verified." } })
    const check = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new PermissionsNotActiveError(restore.scopes)).mockResolvedValueOnce(undefined)
    vi.useFakeTimers()
    try {
      const result = flow.checkGrant(TENANT, restore, check, failed)
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(result).resolves.toEqual({ status: "verified" })
      expect(check).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
    // The grant is verified, so a later check is a single request again, and any other failure is not retried.
    const other = vi.fn(async () => { throw new Error("The signed-in account changed.") })
    await expect(flow.checkGrant(TENANT, restore, other, failed)).resolves.toMatchObject({ issue: { code: "approval_pending" } })
    expect(other).toHaveBeenCalledTimes(1)
  })
})

describe("waitForGrant", () => {
  it("retries only not-active failures and stops at the window", async () => {
    vi.useFakeTimers()
    try {
      const attempt = vi.fn(async () => { throw new PermissionsNotActiveError(["A"]) })
      const result = waitForGrant(attempt, { schedule: { delays: [1_000, 1_000, 1_000], windowMs: 2_500 }, notActive: grantNotActive })
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(result).resolves.toMatchObject({ status: "notActive" })
      expect(attempt).toHaveBeenCalledTimes(3)
      const failure = new Error("network")
      await expect(waitForGrant(async () => { throw failure }, { schedule: CONSENT_WAIT, notActive: grantNotActive })).resolves.toEqual({ status: "failed", error: failure })
    } finally { vi.useRealTimers() }
  })

  it("recognises a grant Microsoft has not applied yet", () => {
    expect(grantNotActive(new PermissionsNotActiveError(["A"]))).toBe(true)
    expect(grantNotActive(Object.assign(new Error("x"), { code: "AADSTS65001" }))).toBe(true)
    expect(grantNotActive(new Error("invalid_grant: AADSTS65001: The user or administrator has not consented"))).toBe(true)
    expect(grantNotActive(new Error("AADSTS50076 MFA required"))).toBe(false)
  })
})
