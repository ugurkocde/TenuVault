import { generateKeyPairSync, sign } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { LicenseService, ReplacementClaimError } from "../src/main/license/service"
import { replacementAccess } from "../src/shared/replacement"
import { memoryStore } from "./helpers"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString()

const A = "11111111-2222-4333-8444-555555555555"
const B = "22222222-3333-4444-8555-666666666666"
const C = "33333333-4444-4555-8666-777777777777"
const INSTALL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const KEY = "TEST-LICENSE-KEY"
const PAIR = { source: A, target: B, at: 1_793_000_000 }

function token(tenantId: string, act: string, extra: Record<string, unknown> = {}): string {
  const iat = Math.floor(Date.now() / 1000)
  const payload = { v: 2, sub: "key-id-1", act, plan: "pro", tenantId, installId: INSTALL, tenants: 2, status: "granted", iat, exp: iat + 14 * 86400, ...extra }
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`
}

let store: ReturnType<typeof memoryStore>
let calls: Array<{ url: string; body: Record<string, unknown>; init?: RequestInit }>
let answer: () => Response

const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>, init })
  return answer()
}) as unknown as typeof fetch

function service() {
  return new LicenseService({
    store, persist: true, publicKey: publicPem, apiBase: "http://127.0.0.1:9", appVersion: "0.6.0", platform: "win32", fetch: fetchMock,
    idToken: async () => null, clientId: () => null,
  })
}

function saveLicense(activations: Record<string, { activationId: string; token: string; source?: "tenant" }>) {
  store.set("license.state", JSON.stringify({ key: KEY, activations }))
}

const twoTenants = (extra: Record<string, unknown> = {}, extraB: Record<string, unknown> = extra) => saveLicense({
  [A]: { activationId: "act-a", token: token(A, "act-a", extra) },
  [B]: { activationId: "act-b", token: token(B, "act-b", extraB) },
})

const claimed = (pair = PAIR) => Response.json({
  replacement: pair,
  entitlements: {
    [A]: { token: token(A, "act-a", { replacement: pair }), activationId: "act-a", plan: "pro", tenants: 2, expiresAt: "x" },
    [B]: { token: token(B, "act-b", { replacement: pair }), activationId: "act-b", plan: "pro", tenants: 2, expiresAt: "x" },
  },
})

beforeEach(() => {
  store = memoryStore()
  store.set("license.installId", INSTALL)
  calls = []
  answer = () => Response.json({ reason: "unexpected" }, { status: 500 })
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
})

describe("replacement claim in license tokens", () => {
  it("exposes the pair and one license group for tenants of the same key", () => {
    twoTenants({ replacement: PAIR })
    const tenants = service().status([]).tenants
    expect(tenants.find((t) => t.tenantId === A)?.replacement).toEqual(PAIR)
    const groups = new Set(tenants.map((t) => t.licenseGroup))
    expect(groups.size).toBe(1)
    expect([...groups][0]).not.toContain("key-id-1")
    expect(replacementAccess(tenants, A, B)).toEqual({ state: "allowed", replacement: PAIR })
  })

  it("drops a malformed or misplaced claim and keeps the token", () => {
    for (const replacement of [{ source: A, target: A, at: 1 }, { source: "nope", target: B, at: 1 }, { source: A, target: B }, "x"]) {
      twoTenants({ replacement })
      const tenant = service().status([]).tenants.find((t) => t.tenantId === A)
      expect(tenant?.entitled).toBe(true)
      expect(tenant?.replacement).toBeUndefined()
    }
    twoTenants({ replacement: PAIR, plan: "msp" })
    expect(service().status([]).tenants.find((t) => t.tenantId === A)?.replacement).toBeUndefined()
    twoTenants({ replacement: PAIR, v: 1 })
    expect(service().status([]).tenants.find((t) => t.tenantId === A)?.replacement).toBeUndefined()
  })

  it("gives tenants of different keys different license groups", () => {
    twoTenants({}, { sub: "key-id-2" })
    const tenants = service().status([]).tenants
    expect(tenants[0]?.licenseGroup).not.toBe(tenants[1]?.licenseGroup)
    expect(replacementAccess(tenants, A, B).state).toBe("not-eligible")
  })
})

describe("claimReplacement", () => {
  it("sends both activations and stores the returned tokens", async () => {
    twoTenants()
    answer = () => claimed()
    const license = service()
    expect(replacementAccess(license.status([]).tenants, A, B)).toEqual({ state: "required", canClaim: true })
    expect(await license.claimReplacement(A.toUpperCase(), B)).toEqual(PAIR)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("http://127.0.0.1:9/api/desktop-license/replacement")
    expect(calls[0]!.body).toEqual({ key: KEY, installId: INSTALL, appVersion: "0.6.0", source: { tenantId: A, activationId: "act-a" }, target: { tenantId: B, activationId: "act-b" } })
    expect(calls[0]!.init?.redirect).toBe("error")
    expect(replacementAccess(license.status([]).tenants, A, B)).toEqual({ state: "allowed", replacement: PAIR })
    expect(replacementAccess(service().status([]).tenants, A, B).state).toBe("allowed")
  })

  it("reports the recorded pair when the key already has another one", async () => {
    twoTenants()
    const other = { source: A, target: C, at: 1 }
    answer = () => Response.json({ error: "x", reason: "replacement_used", replacement: other }, { status: 409 })
    const license = service()
    const error = await license.claimReplacement(A, B).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ReplacementClaimError)
    // Both tenants were refreshed so their tokens can carry the recorded pair.
    expect(calls.map((call) => call.url.split("/").pop())).toEqual(["replacement", "refresh", "refresh"])
    expect(error).toMatchObject({ reason: "replacement_used", replacement: other })
    expect((error as Error).message).toMatch(/support@tenuvault\.com/)
  })

  it("maps the other refusals and keeps the cached tokens", async () => {
    for (const [response, reason] of [
      [Response.json({ reason: "not_needed" }, { status: 400 }), "not_needed"],
      [Response.json({ reason: "activation_mismatch" }, { status: 403 }), "activation_mismatch"],
      [Response.json({ reason: "expired" }, { status: 403 }), "activation_mismatch"],
      [Response.json({ reason: "rate_limited" }, { status: 429 }), "unavailable"],
      [Response.json({ reason: "storage_unavailable" }, { status: 503 }), "unavailable"],
      [new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }), "unavailable"],
      [Response.json({ replacement: { source: A, target: C, at: 1 }, entitlements: {} }), "unavailable"],
    ] as const) {
      twoTenants()
      answer = () => response.clone()
      const license = service()
      await expect(license.claimReplacement(A, B)).rejects.toMatchObject({ reason })
      expect(license.status([]).tenants.every((t) => t.entitled && !t.replacement)).toBe(true)
    }
  })

  it("reports an unreachable service", async () => {
    twoTenants()
    answer = () => { throw new TypeError("fetch failed") }
    await expect(service().claimReplacement(A, B)).rejects.toMatchObject({ reason: "unavailable" })
  })

  it("refuses without both key activations on this computer, without calling the service", async () => {
    saveLicense({ [A]: { activationId: "act-a", token: token(A, "act-a") }, [B]: { activationId: "act-b", token: token(B, "act-b"), source: "tenant" } })
    await expect(service().claimReplacement(A, B)).rejects.toMatchObject({ reason: "not_eligible" })
    twoTenants({}, { sub: "key-id-2" })
    await expect(service().claimReplacement(A, B)).rejects.toMatchObject({ reason: "not_eligible" })
    twoTenants({ plan: "msp" })
    await expect(service().claimReplacement(A, B)).rejects.toMatchObject({ reason: "not_eligible" })
    twoTenants()
    await expect(service().claimReplacement(A, A)).rejects.toMatchObject({ reason: "not_eligible" })
    await expect(service().claimReplacement(A, C)).rejects.toMatchObject({ reason: "not_eligible" })
    expect(calls).toHaveLength(0)
  })
})
