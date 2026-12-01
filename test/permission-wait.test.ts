import { request } from "node:http"
import type { Configuration } from "@azure/msal-node"
import { stagedPackActions } from "../src/main/auth/staged-pack-actions"
import { describe, expect, it, vi } from "vitest"
import { confirmedScopes, NOT_ACTIVE_ISSUE, PackConsentFlow, RECEIPT_TTL_MS } from "../src/main/auth/pack-consent"
import { grantNotActive, PermissionsNotActiveError, waitForGrant } from "../src/main/auth/grant-wait"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { servicePack, type PermissionPack } from "../src/shared/services/permission-packs"

const msal = vi.hoisted(() => ({ accounts: [] as unknown[], acquire: vi.fn(), redeem: vi.fn() }))
vi.mock("@azure/msal-node", async importOriginal => ({
  ...await importOriginal<typeof import("@azure/msal-node")>(),
  PublicClientApplication: class {
    constructor(private readonly config: Configuration) {}
    getAllAccounts = async () => {
      if (!msal.redeem.getMockImplementation()) return msal.accounts
      let serialized = ""
      const tokenCache = { deserialize: (value: string) => { serialized = value } }
      await this.config.cache?.cachePlugin?.beforeCacheAccess({ tokenCache, cacheHasChanged: false } as never)
      return serialized ? JSON.parse(serialized) : []
    }
    getAuthCodeUrl = async ({ redirectUri, state }: { redirectUri: string; state: string }) =>
      `https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?${new URLSearchParams({ redirect_uri: redirectUri, state })}`
    acquireTokenByCode = async () => {
      const result = await msal.redeem()
      const tokenCache = { serialize: () => JSON.stringify([result.account]) }
      await this.config.cache?.cachePlugin?.afterCacheAccess({ tokenCache, cacheHasChanged: true } as never)
      return result
    }
    acquireTokenSilent = msal.acquire
  },
}))
const { AuthManager } = await import("../src/main/auth/msal")

const TENANT = "aaaaaaaa-1111-1111-1111-111111111111"
const ANOTHER = "bbbbbbbb-1111-1111-1111-111111111111"
const pack = servicePack("intune", "restore")

/** Answers Microsoft's admin consent page with a confirmation, like the browser does. */
const approve = (extra: Record<string, string> = {}) => async (url: string) => {
  const params = new URL(url).searchParams
  const redirect = new URL(params.get("redirect_uri")!)
  const query = new URLSearchParams({ state: params.get("state")!, tenant: TENANT, admin_consent: "True", scope: params.get("scope")!, ...extra })
  await new Promise<void>((resolve, reject) => {
    request({ hostname: "127.0.0.1", port: redirect.port, path: `/?${query}`, headers: { Host: redirect.host } }, response => {
      response.resume()
      resolve()
    }).on("error", reject).end()
  })
}
const notActive = () => Object.assign(new Error("Intune restore approval is still needed. (AADSTS65001)"), { code: "AADSTS65001" })
const deferred = () => {
  let resolve!: () => void, reject!: (error: unknown) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup(options: { plan?: () => PermissionPack[]; openBrowser?: (url: string) => Promise<void> } = {}) {
  let now = 0
  const signInForPack = vi.fn<() => Promise<void>>(async () => { throw notActive() })
  const recheck = vi.fn<(tenant: string, pack: PermissionPack) => Promise<void>>(async () => undefined)
  const flow = new PackConsentFlow({ plan: async () => options.plan?.() ?? [pack], openBrowser: options.openBrowser ?? approve(), signInForPack, recheck, now: () => now })
  return { flow, signInForPack, recheck, advance: (ms: number) => { now += ms } }
}

describe("the consent receipt", () => {
  it("is not waited on after 30 minutes", async () => {
    const { flow, recheck, advance } = setup()
    recheck.mockRejectedValue(notActive())
    await expect(flow.act(TENANT, pack.id, "open")).resolves.toEqual({ status: "received" })
    advance(RECEIPT_TTL_MS)
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toMatchObject({ status: "waiting", issue: { code: "AADSTS65001" } })
    expect(recheck).toHaveBeenCalledOnce()
  })

  it("covers only the scopes Microsoft confirmed, so a pack that gained scopes needs consent again", async () => {
    let current = pack
    const { flow, recheck } = setup({ plan: () => [current] })
    await expect(flow.act(TENANT, pack.id, "open")).resolves.toEqual({ status: "received" })
    recheck.mockRejectedValueOnce(notActive())
    // Another restore area enabled after the consent: the same pack id now asks for one more scope.
    current = { ...pack, scopes: [...pack.scopes, "Example.ReadWrite.All"] }
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toMatchObject({ status: "waiting", issue: { code: "AADSTS65001" } })
    expect(recheck).toHaveBeenCalledOnce()
    // The scopes Microsoft confirmed still get the wait.
    current = pack
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toEqual({ status: "verified" })
    expect(recheck).toHaveBeenCalledTimes(2)
  })

  it("keeps only the requested scopes Microsoft's reply lists, bare or qualified", () => {
    const [first, ...rest] = pack.scopes
    expect(confirmedScopes(pack, [])).toEqual(pack.scopes)
    expect(confirmedScopes(pack, rest.map(scope => `https://graph.microsoft.com/${scope}`))).toEqual(rest)
    expect(confirmedScopes(pack, [first!.toUpperCase()])).toEqual([first])
  })

  it("from a reply that lists fewer scopes does not cover the pack", async () => {
    const { flow, recheck } = setup({ openBrowser: approve({ scope: `https://graph.microsoft.com/${pack.scopes[0]}` }) })
    await flow.act(TENANT, pack.id, "open")
    recheck.mockRejectedValueOnce(notActive())
    await expect(flow.act(TENANT, pack.id, "check")).resolves.toMatchObject({ status: "waiting", issue: { code: "AADSTS65001" } })
    expect(recheck).toHaveBeenCalledOnce()
  })
})

describe("Cancel during an attempt", () => {
  const failed = () => ({ status: "waiting" as const, issue: { code: "approval_pending", message: "Restore permissions could not be verified." } })

  it("never verifies a restore check that succeeds after Cancel", async () => {
    const { flow } = setup()
    await flow.act(TENANT, pack.id, "open")
    const second = deferred()
    const check = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new PermissionsNotActiveError(pack.scopes)).mockReturnValueOnce(second.promise)
    vi.useFakeTimers()
    try {
      const result = flow.checkGrant(TENANT, pack, check, failed)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(check).toHaveBeenCalledTimes(2)
      flow.cancel()
      second.resolve()
      await expect(result).resolves.toEqual({ status: "waiting", issue: NOT_ACTIVE_ISSUE })
    } finally { vi.useRealTimers() }
  })

  it("never verifies a single restore check that succeeds after Cancel", async () => {
    const { flow } = setup()
    const only = deferred()
    const result = flow.checkGrant(TENANT, pack, () => only.promise, failed)
    flow.cancel()
    only.resolve()
    await expect(result).resolves.toMatchObject({ issue: { code: "approval_pending" } })
  })

  it("never verifies Check again when a single sign-in succeeds after Cancel", async () => {
    const { flow, signInForPack, recheck } = setup()
    recheck.mockRejectedValueOnce(Object.assign(new Error("Sign in again."), { code: "sign_in_required" }))
    const started = deferred()
    const signIn = deferred()
    signInForPack.mockImplementationOnce(async () => {
      started.resolve()
      await signIn.promise
    })
    const result = flow.act(TENANT, pack.id, "check")
    await started.promise
    expect(flow.cancel()).toBe(true)
    signIn.resolve()
    await expect(result).resolves.toMatchObject({ status: "error", issue: { code: "consent_interrupted" } })
  })

  it("reports a real failure that arrives after Cancel", async () => {
    const { flow, recheck } = setup()
    await flow.act(TENANT, pack.id, "open")
    const second = deferred()
    recheck.mockReturnValueOnce(second.promise)
    vi.useFakeTimers()
    try {
      const result = flow.act(TENANT, pack.id, "check")
      await vi.advanceTimersByTimeAsync(2_000)
      expect(recheck).toHaveBeenCalledTimes(1)
      flow.cancel()
      second.reject(Object.assign(new Error("Microsoft signed in with a different account."), { code: "wrong_account" }))
      await expect(result).resolves.toMatchObject({ status: "error", issue: { code: "wrong_account" } })
    } finally { vi.useRealTimers() }
  })

  it("in waitForGrant: success after abort is not active, other failures still fail", async () => {
    const controller = new AbortController()
    const schedule = { delays: [1_000], windowMs: 10_000 }
    await expect(waitForGrant(async () => { controller.abort() }, { schedule, notActive: grantNotActive, signal: controller.signal })).resolves.toMatchObject({ status: "notActive" })
    const other = new AbortController()
    const failure = new Error("network")
    await expect(waitForGrant(async () => { other.abort(); throw failure }, { schedule, notActive: grantNotActive, signal: other.signal })).resolves.toEqual({ status: "failed", error: failure })
  })
})

describe("temporary restore token", () => {
  it("reports a wrong tenant before missing scopes", async () => {
    const stored = { tenantId: TENANT, clientId: TENUVAULT_CLIENT_ID, username: "admin@contoso.com", homeAccountId: "home" }
    const auth = new AuthManager({
      fetch: async () => new Response("{}"),
      cachePlugin: () => ({ beforeCacheAccess: async () => undefined, afterCacheAccess: async () => undefined }),
      openBrowser: async () => undefined,
      accountStore: { get: () => stored, set: () => undefined, delete: () => undefined, list: () => [stored] },
    })
    msal.accounts = [{ homeAccountId: "home", tenantId: ANOTHER, username: "admin@contoso.com", environment: "login.microsoftonline.com", localAccountId: "oid" }]
    msal.acquire.mockResolvedValue({ accessToken: "opaque", account: msal.accounts[0], scopes: [] })
    const cache = { beforeCacheAccess: async () => undefined, afterCacheAccess: async () => undefined }
    const failure = await auth.temporaryGraphToken(TENANT, cache, pack.scopes).catch((error: unknown) => error)
    expect(failure).not.toBeInstanceOf(PermissionsNotActiveError)
    expect(failure).toMatchObject({ message: "The signed-in account does not belong to this tenant." })
  })
})

describe("onboarding Check again", () => {
  const onboarding: PermissionPack = { id: "onboarding-backup", label: "selected backup", resource: "graph", scopes: servicePack("intune", "backup").scopes }

  it("waits for the tenant Microsoft named when the consent was for a new tenant", async () => {
    const { flow, recheck } = setup({ plan: () => [onboarding] })
    await expect(flow.act("organizations", onboarding.id, "open")).resolves.toEqual({ status: "received" })
    vi.useFakeTimers()
    try {
      recheck.mockRejectedValueOnce(notActive())
      const check = flow.act(TENANT, onboarding.id, "check")
      await vi.advanceTimersByTimeAsync(6_000)
      await expect(check).resolves.toEqual({ status: "verified" })
      expect(recheck).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it("silently rechecks the account its sign-in staged before the scopes were granted", async () => {
    const account = { homeAccountId: "home", tenantId: TENANT, username: "admin@contoso.com", environment: "login.microsoftonline.com", localAccountId: "oid" }
    const token = (scopes: readonly string[]) => `header.${Buffer.from(JSON.stringify({
      tid: TENANT, azp: TENUVAULT_CLIENT_ID, oid: account.localAccountId, scp: scopes.join(" "),
    })).toString("base64url")}.signature`
    const store = { get: () => null }
    const auth = new AuthManager({
      fetch: async () => { throw new Error("Unexpected network request") },
      cachePlugin: () => { throw new Error("Expected the staged cache") },
      openBrowser: async url => {
        const params = new URL(url).searchParams
        const redirect = new URL(params.get("redirect_uri")!)
        const body = new URLSearchParams({ state: params.get("state")!, code: "authorization-code" }).toString()
        await new Promise<void>((resolve, reject) => {
          request({ hostname: "127.0.0.1", port: redirect.port, method: "POST", headers: {
            Host: redirect.host, "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body),
          } }, response => { response.resume(); resolve() }).on("error", reject).end(body)
        })
      },
      accountStore: { get: () => null, set: () => { throw new Error("Account was committed") }, delete: () => undefined, list: () => [] },
    })
    const actions = stagedPackActions(auth, store)
    msal.redeem.mockResolvedValue({ account, accessToken: token(["User.Read"]) })
    msal.acquire.mockResolvedValue({ account, accessToken: token(onboarding.scopes) })
    try {
      await expect(actions.signInForPack(TENANT, onboarding, true))
        .rejects.toMatchObject({ code: "AADSTS65001" })
      await expect(actions.recheck(TENANT, onboarding))
        .resolves.toBeUndefined()
      expect(msal.acquire).toHaveBeenLastCalledWith(expect.objectContaining({ account, forceRefresh: true }))
    } finally { msal.redeem.mockReset(); msal.acquire.mockReset() }
  })
})
