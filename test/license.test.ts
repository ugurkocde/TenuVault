import { planGuard } from "../src/main/api/plan-gates"
import { allows, allowsAuditLog, allowsCisRemediation, FEATURE_PLAN, planLabel, type Feature } from "../src/shared/plans"
import { feedbackPlanLabel } from "../src/shared/feedback"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { prepareScheduledCoverage } from "../src/main/backup/schedule-prepare"
import { BackupScheduler } from "../src/main/backup/scheduler"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CLOCK_TOLERANCE_MS,
  FAILURE_COOLDOWN_MS,
  LICENSE_REQUEST_TIMEOUT_MS,
  LicenseService,
  THROTTLE_MAX_WAIT_MS,
  TOKEN_SIGNATURE_PROBLEM,
  decodeToken,
  entitlementCurrent,
  type LicenseServiceOptions,
} from "../src/main/license/service"
import { memoryStore } from "./helpers"
import { earliestExpiringTenant, licenseChipState, licenseExpiryWarning, offlineDeadline } from "../src/renderer/lib/license"
import * as licenseUi from "../src/renderer/lib/license"
import LicensePage from "../src/renderer/pages/LicensePage"
import type { LicenseStatus } from "../src/shared/ipc"

vi.mock("../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../src/portal/contexts/TenantContext", () => ({ useTenants: () => [], useSelectedTenant: () => ({ selectedTenantId: null, selectedTenant: undefined, setSelectedTenantId: () => {} }) }))

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString()

const TENANT = "11111111-2222-3333-4444-555555555555"
const TENANT_B = "22222222-3333-4444-5555-666666666666"
const INSTALL = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
const APP_ID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
const DAY = 24 * 60 * 60_000
const T0 = Date.UTC(2026, 8, 1, 12, 0, 0)

function token(overrides: Record<string, unknown> = {}, key = privateKey): string {
  const iat = Math.floor(T0 / 1000)
  const payload = {
    v: 1,
    sub: "sub",
    act: "act-1",
    plan: "pro",
    tenantId: TENANT,
    installId: INSTALL,
    tenants: 1,
    status: "granted",
    iat,
    exp: iat + 14 * 24 * 60 * 60,
    ...overrides,
  }
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`
}

type Store = ReturnType<typeof memoryStore>
type Call = { action: string; body: Record<string, unknown> }

let store: Store
let calls: Call[]
let fetchInits: Array<RequestInit | undefined>
let answer: (call: Call) => Response | Promise<Response>

const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const call = {
    action: String(url).split("/").pop() ?? "",
    body: init?.body === undefined ? {} : JSON.parse(init.body as string) as Record<string, unknown>,
  }
  calls.push(call)
  fetchInits.push(init)
  return answer(call)
}) as unknown as typeof fetch

function service(options: Partial<LicenseServiceOptions> & { idTokenValue?: string | null } = {}) {
  const { idTokenValue = "id.token.value", ...rest } = options
  return new LicenseService({
    store,
    persist: true,
    publicKey: publicPem,
    apiBase: "http://127.0.0.1:9",
    appVersion: "0.0.0-test",
    platform: "darwin",
    fetch: fetchMock,
    idToken: async (tenant) => ([TENANT, TENANT_B].includes(tenant) ? idTokenValue : null),
    clientId: (tenant) => ([TENANT, TENANT_B].includes(tenant) ? APP_ID : null),
    ...rest,
  })
}

// A token for the tenant of the request, issued now.
const fresh = (act: string, extra: Record<string, unknown> = {}) =>
  token({ act, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 14 * 86400, ...extra })
const granted = (act: string, extra: Record<string, unknown> = {}, claims: Record<string, unknown> = {}) =>
  Response.json({ token: fresh(act, claims), activationId: act, plan: "pro", ...extra })
const denied = (reason: string) => Response.json({ reason }, { status: 403 })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function storeLicense(tokenValue: string, seen?: number): void {
  store.set(
    "license.state",
    JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: { [TENANT]: { activationId: "act-1", token: tokenValue } },
      ...(seen !== undefined ? { seen } : {}),
    }),
  )
}

const entitled = (license: LicenseService, tenant = TENANT) =>
  license.status([tenant]).tenants.find((t) => t.tenantId === tenant)?.entitled ?? false

function renderLicensePage(status: LicenseStatus): string {
  const hook = vi.spyOn(licenseUi, "useLicense").mockReturnValue({ status, signedInTenantIds: new Set(), error: null, refresh: async () => {} })
  try {
    return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LicensePage)))
  } finally {
    hook.mockRestore()
  }
}

beforeEach(() => {
  store = memoryStore()
  store.set("license.installId", INSTALL)
  calls = []
  fetchInits = []
  answer = () => Response.json({ reason: "unexpected" }, { status: 500 })
})

describe("entitlementCurrent", () => {
  const exp = Math.floor(T0 / 1000) + 3600

  it("requires a granted status and a finite expiry", () => {
    expect(entitlementCurrent({ exp, status: "granted" }, T0, T0)).toBe(true)
    expect(entitlementCurrent({ exp, status: "revoked" as "granted" }, T0, T0)).toBe(false)
    expect(entitlementCurrent({ exp: `${exp}` as unknown as number, status: "granted" }, T0, T0)).toBe(false)
    expect(entitlementCurrent({ exp: Infinity, status: "granted" }, T0, T0)).toBe(false)
  })

  it("rejects a clock set back beyond the tolerance", () => {
    expect(entitlementCurrent({ exp, status: "granted" }, T0, T0 + CLOCK_TOLERANCE_MS + 1)).toBe(false)
    expect(entitlementCurrent({ exp, status: "granted" }, T0, T0 + CLOCK_TOLERANCE_MS)).toBe(true)
  })
})

describe("LicenseService offline verification", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }))
  afterEach(() => vi.useRealTimers())

  const entitledAt = (time: number) => {
    vi.setSystemTime(time)
    return entitled(service())
  }

  it.each([1, 2])("stays valid offline for the version %s token lifetime", (v) => {
    storeLicense(token({ v }))
    expect(entitledAt(T0 + DAY)).toBe(true)
    expect(entitledAt(T0 + 13 * DAY)).toBe(true)
    expect(entitledAt(T0 + 15 * DAY)).toBe(false)
  })

  it("refuses the cached token after the clock is set back, across restarts", () => {
    storeLicense(token())
    expect(entitledAt(T0 + 13 * DAY)).toBe(true)
    expect(entitledAt(T0 + 6 * DAY)).toBe(false)
    expect(entitledAt(T0 + 13 * DAY - CLOCK_TOLERANCE_MS)).toBe(true)
  })

  it("refuses a stored mark that is ahead of the clock", () => {
    storeLicense(token(), T0 + 5 * DAY)
    expect(entitledAt(T0 + 2 * DAY)).toBe(false)
  })

  it("refuses a signed token without a granted status or numeric expiry", () => {
    storeLicense(token({ status: undefined }))
    expect(entitledAt(T0 + DAY)).toBe(false)
    storeLicense(token({ exp: `${Math.floor(T0 / 1000) + 14 * 86400}` }))
    expect(entitledAt(T0 + DAY)).toBe(false)
  })

  it.each([1, 2])("refuses a version %s token bound to another tenant, installation or activation", (v) => {
    storeLicense(token({ v, tenantId: TENANT_B }))
    expect(entitledAt(T0 + DAY)).toBe(false)
    storeLicense(token({ v, installId: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee" }))
    expect(entitledAt(T0 + DAY)).toBe(false)
    storeLicense(token({ v, act: "act-other" }))
    expect(entitledAt(T0 + DAY)).toBe(false)
  })

  it("verifies nothing with a key other than the signing key, as in an unconfigured build", () => {
    const placeholder = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()
    storeLicense(token())
    vi.setSystemTime(T0 + DAY)
    expect(entitled(service({ publicKey: placeholder }))).toBe(false)
  })
})

describe("LicenseService key expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(T0)
  })
  afterEach(() => vi.useRealTimers())

  it.each([undefined, (T0 + 20 * DAY) / 1000])("keeps version 1 expiry limited to the offline token (%s)", (keyExp) => {
    storeLicense(token({ keyExp }))
    const status = service().status([TENANT])
    expect(status.validUntil).toBeNull()
    expect(status.tenants[0]).toMatchObject({
      entitled: true, validUntil: null, expiresAt: new Date(T0 + 14 * DAY).toISOString(),
    })
    expect(licenseExpiryWarning(status)).toBeNull()
  })

  it.each([45, 20, 30])("exposes a version 2 key expiry %s days away separately from token expiry", (days) => {
    const validUntil = new Date(T0 + days * DAY).toISOString()
    storeLicense(token({ v: 2, keyExp: (T0 + days * DAY) / 1000 }))
    const status = service().status([TENANT])
    expect(status.validUntil).toBe(validUntil)
    expect(status.tenants[0]).toMatchObject({
      entitled: true, validUntil, expiresAt: new Date(T0 + 14 * DAY).toISOString(),
    })
    expect(licenseExpiryWarning(status)).toBe(days > 30 ? null : "expiring")
  })

  it("reports the nearer offline deadline and the tenant whose license expires first", () => {
    const tenants = [
      { tenantId: "a", entitled: true, expiresAt: new Date(T0 + DAY).toISOString(), validUntil: new Date(T0 + 20 * DAY).toISOString(), source: "key" },
      { tenantId: "b", entitled: true, expiresAt: new Date(T0 + 10 * DAY).toISOString(), validUntil: new Date(T0 + 5 * DAY).toISOString(), source: "tenant" },
    ] as never[]
    expect(offlineDeadline({ offline: false, tenants }, T0)).toBeNull()
    expect(offlineDeadline({ offline: true, tenants }, T0)).toBe(new Date(T0 + DAY).toISOString())
    expect(earliestExpiringTenant({ validUntil: new Date(T0 + 5 * DAY).toISOString(), tenants })).toMatchObject({ tenantId: "b", source: "tenant" })
    expect(earliestExpiringTenant({ validUntil: null, tenants })).toBeNull()
  })

  it("does not warn more than 30 days ahead or when no date is supplied", () => {
    expect(licenseExpiryWarning({ validUntil: new Date(T0 + 30 * DAY + 1).toISOString() })).toBeNull()
    expect(licenseExpiryWarning({ validUntil: null })).toBeNull()
    expect(licenseExpiryWarning({ validUntil: "invalid" })).toBeNull()
  })

  it("accepts a version 2 renewing subscription without key expiry", () => {
    storeLicense(token({ v: 2 }))
    const status = service().status([TENANT])
    expect(status.validUntil).toBeNull()
    expect(status.tenants[0]).toMatchObject({ entitled: true, validUntil: null })
    expect(licenseExpiryWarning(status)).toBeNull()
  })

  it("treats a null key expiry on a version 2 token as no expiry", () => {
    storeLicense(token({ v: 2, keyExp: null } as never))
    const status = service().status([TENANT])
    expect(status.tenants[0]).toMatchObject({ entitled: true, validUntil: null })
    expect(status.validUntil).toBeNull()
  })

  it("uses the earliest expiry across key and organization licenses", () => {
    const later = new Date(T0 + 45 * DAY).toISOString()
    const earlier = new Date(T0 + 20 * DAY).toISOString()
    store.set("license.state", JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: {
        [TENANT]: { activationId: "act-1", token: token({ v: 2, keyExp: Date.parse(later) / 1000 }) },
        [TENANT_B]: {
          activationId: "act-2", source: "tenant",
          token: token({ v: 2, act: "act-2", tenantId: TENANT_B, keyExp: Date.parse(earlier) / 1000 }),
        },
      },
    }))
    const status = service().status([TENANT, TENANT_B])
    expect(status.validUntil).toBe(earlier)
    expect(status.tenants.map(tenant => tenant.validUntil)).toEqual([later, earlier])
    expect(licenseExpiryWarning(status)).toBe("expiring")
  })

  it.each([-1, 0])("warns about an expired key while its offline token is still current (%s days)", (days) => {
    const validUntil = new Date(T0 + days * DAY).toISOString()
    storeLicense(token({ v: 2, keyExp: Date.parse(validUntil) / 1000 }))
    const status = service().status([TENANT])
    expect(status.tenants[0]).toMatchObject({ entitled: true, plan: "pro", validUntil })
    expect(licenseExpiryWarning(status)).toBe("expired")
  })

  it("still falls back to Community when the server refuses an expired key", async () => {
    storeLicense(token({ v: 2, keyExp: (T0 - DAY) / 1000 }))
    const license = service()
    answer = () => denied("expired")
    await license.refreshAll()
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    const status = license.status([TENANT])
    expect(status.validUntil).toBeNull()
    expect(status.tenants[0]).toMatchObject({ entitled: false, plan: "community", validUntil: null })
    expect(licenseExpiryWarning(status)).toBeNull()
  })

  it.each([0, 3, "2"])("rejects an unsupported token version: %s", (v) => {
    storeLicense(token({ v }))
    expect(entitled(service())).toBe(false)
  })

  it("reports a version 2 trial key with its end separate from validUntil", () => {
    const validUntil = new Date(T0 + 20 * DAY).toISOString()
    storeLicense(token({ v: 2, keyExp: (T0 + 20 * DAY) / 1000, trial: true }))
    const status = service().status([TENANT])
    // The trial end is reported on its own, so it never stands in for another license's expiry.
    expect(status).toMatchObject({ trial: true, trialEndsAt: validUntil, validUntil: null, plan: "pro" })
    expect(status.tenants[0]).toMatchObject({ trial: true, validUntil })
    expect(licenseExpiryWarning(status)).toBeNull()
  })

  it("ends a trial at its key expiry even while the offline token is current", () => {
    storeLicense(token({ v: 2, keyExp: (T0 - 60_000) / 1000, trial: true }))
    expect(entitled(service())).toBe(false)
    // A paid key that expired keeps the offline grace of its token.
    storeLicense(token({ v: 2, keyExp: (T0 - 60_000) / 1000 }))
    expect(entitled(service())).toBe(true)
  })

  it("ignores a trial claim without a key expiry or on a version 1 token", () => {
    storeLicense(token({ v: 2, trial: true }))
    expect(service().status([TENANT]).trial).toBe(false)
    storeLicense(token({ keyExp: (T0 + 20 * DAY) / 1000, trial: true }))
    const v1 = service().status([TENANT])
    expect(v1.trial).toBe(false)
    expect(v1.tenants[0]?.trial).toBe(false)
  })

  it.each(["yes", false, 1])("rejects a malformed version 2 trial claim: %s", (trial) => {
    storeLicense(token({ v: 2, keyExp: (T0 + 20 * DAY) / 1000, trial }))
    expect(entitled(service())).toBe(false)
  })

  it.each(["1790000000", 1e20, true])("rejects malformed version 2 key expiry: %s", (keyExp) => {
    storeLicense(token({ v: 2, keyExp }))
    expect(entitled(service())).toBe(false)
  })

  it("reports CIS internal access only for a valid token carrying the server-issued claim", () => {
    storeLicense(token({ cis: "internal" }))
    expect(service().cisInternal()).toBe(true)
    expect(service({ tenantPresent: () => false }).cisInternal()).toBe(false)
    storeLicense(token({ cis: "internal", exp: Math.floor(T0 / 1000) - 1 }))
    expect(service().cisInternal()).toBe(false)
    storeLicense(token())
    expect(service().cisInternal()).toBe(false)
  })

  it("exposes the entitlement token only for a present tenant with a valid token", () => {
    const valid = token()
    storeLicense(valid)
    expect(service().entitlementToken(TENANT)).toBe(valid)
    expect(service({ tenantPresent: () => false }).entitlementToken(TENANT)).toBeNull()
    expect(service().plan(TENANT)).not.toBeNull()
    expect(service({ tenantPresent: () => false }).plan(TENANT)).toBeNull()
    storeLicense(token({ exp: Math.floor(T0 / 1000) - 1 }))
    expect(service().entitlementToken(TENANT)).toBeNull()
  })

  it("keeps a removed tenant's token unavailable across casing and restart after a failed release", async () => {
    storeLicense(token({ cis: "internal" }))
    answer = () => { throw new Error("network down") }
    await expect(service().releaseTenant(TENANT)).rejects.toThrow()
    expect(service().entitlementToken(TENANT.toUpperCase())).toBeNull()
    // A fresh service over the same store simulates an app restart.
    expect(service().entitlementToken(TENANT)).toBeNull()
    expect(service().cisInternal()).toBe(false)
    // The plan follows the same rule, so plan-gated work (CIS Benchmarks among it) ends with the tenant.
    expect(service().plan(TENANT)).toBeNull()
  })

  it("rejects a token whose CIS claim has an unknown value", () => {
    storeLicense(token({ cis: "customer" }))
    const license = service()
    expect(entitled(license)).toBe(false)
    expect(license.cisInternal()).toBe(false)
  })

  it("verifies the signature over version 2 key expiry", () => {
    const [body, signature] = token({ v: 2, keyExp: (T0 + 20 * DAY) / 1000 }).split(".")
    const payload = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"))
    payload.keyExp += DAY / 1000
    storeLicense(`${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`)
    expect(entitled(service())).toBe(false)
  })
})

describe("LicenseService storage", () => {
  it("removes the state of the offline TV1 licenses it replaced", () => {
    for (const key of ["license.key", "license.trialStartedAt", "license.lastSeenAt", "license.tenants"]) store.set(key, "x")
    service().status([])
    expect([...store.values.keys()]).toEqual(["license.installId"])
  })

  it("creates a stable installation ID", () => {
    store = memoryStore()
    service().status([])
    const id = store.get("license.installId")
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    service().status([])
    expect(store.get("license.installId")).toBe(id)
  })

  it("drops damaged stored activations instead of breaking license checks", () => {
    const good = token()
    store.set("license.state", JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: {
        [TENANT]: { activationId: "act-1", token: good },
        [TENANT_B]: { activationId: "act-2", token: 42 },
        "33333333-4444-5555-6666-777777777777": null,
        "44444444-5555-6666-7777-888888888888": { token: good },
        "55555555-6666-7777-8888-999999999999": { activationId: "act-5", token: good, source: "elsewhere" },
      },
    }))
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(T0 + DAY)
    try {
      const status = service().status([TENANT, TENANT_B])
      // The well-formed activation still licenses its tenant; the damaged ones read as unlicensed.
      expect(status.tenants.map((t) => t.entitled)).toEqual([true, false])
    } finally {
      vi.useRealTimers()
    }
  })

  it("waits long enough for a slow but healthy activation on the service", () => {
    // The service may take several sequential Polar calls (10 seconds each there); the desktop
    // deadline must stay well above the old 20 seconds so first activations are not abandoned.
    expect(LICENSE_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(40_000)
  })

  it("keeps the key in memory only when OS encryption is unavailable", async () => {
    answer = () => granted("act-key")
    const license = service({ persist: false })
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(license.status([TENANT])).toMatchObject({ hasKey: true, persisted: false })
    expect(store.get("license.state")).toBeNull()
  })
})

describe("LicenseService key activations", () => {
  it("activates each tenant on first use and then answers from the cached token", async () => {
    answer = ({ body }) =>
      body.tenantId === TENANT
        ? granted("act-a", { plan: "msp", tenants: 10 }, { plan: "msp", tenants: 10 })
        : granted("act-b", { plan: "msp", tenants: 10 }, { plan: "msp", tenants: 10, tenantId: TENANT_B })
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    expect(license.status([]).message).toMatch(/Sign in to a tenant/)

    await license.requireEntitlement(TENANT)
    await license.requireEntitlement(TENANT_B.toUpperCase())
    await license.requireEntitlement(TENANT)
    expect(calls.map((c) => [c.action, c.body.tenantId])).toEqual([
      ["activate", TENANT],
      ["activate", TENANT_B],
    ])
    expect(calls[0]!.body).toMatchObject({
      key: "TEST-LICENSE-KEY",
      installId: INSTALL,
      os: "darwin",
      appVersion: "0.0.0-test",
      clientId: APP_ID,
      idToken: "id.token.value",
    })
    // Requests carrying the license key or an ID token must never follow a
    // redirect: a 307 or 308 would replay the body to another origin.
    expect(fetchInits.length).toBeGreaterThan(0)
    expect(fetchInits.every((init) => init?.redirect === "error")).toBe(true)

    // Survives a restart.
    const status = service().status([TENANT, TENANT_B])
    expect(status).toMatchObject({ hasKey: true, keyHint: "****-KEY", plan: "msp", tenantLimit: 10, message: null })
    expect(status.tenants.map((t) => [t.tenantId, t.entitled, t.source])).toEqual([
      [TENANT, true, "key"],
      [TENANT_B, true, "key"],
    ])
  })

  it("refuses a tenant beyond the allowance and pauses before asking again", async () => {
    answer = ({ action, body }) =>
      action === "tenant" ? denied("tenant_not_licensed") : body.tenantId === TENANT ? granted("act-a") : denied("tenant_limit")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    calls = []
    await expect(license.requireEntitlement(TENANT_B)).rejects.toThrow("maximum number of tenants")
    expect(calls.map((c) => c.action)).toEqual(["activate", "health", "tenant"])
    // Bursts of token requests do not call the service again.
    await expect(license.requireEntitlement(TENANT_B)).rejects.toThrow("maximum number of tenants")
    expect(calls).toHaveLength(3)
    expect(license.status([TENANT_B]).tenants[0]).toMatchObject({ entitled: false, message: expect.stringMatching(/maximum/) })
    // An action the admin started asks again.
    await expect(license.requireEntitlement(TENANT_B, { retry: true })).rejects.toThrow("maximum number of tenants")
    expect(calls).toHaveLength(5)
    expect(FAILURE_COOLDOWN_MS).toBeGreaterThan(0)
  })

  it("shares one activation request between concurrent token requests", async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    answer = async () => {
      await gate
      return granted("act-a")
    }
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    const all = Promise.all([license.requireEntitlement(TENANT), license.requireEntitlement(TENANT)])
    release()
    await all
    expect(calls).toHaveLength(1)
  })

  it("keeps the cached token through an outage and drops it on a confirmed refusal", async () => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])

    answer = () => Response.json({ reason: "upstream" }, { status: 502 })
    await license.refreshAll()
    expect(entitled(license)).toBe(true)
    expect(license.status([TENANT]).offline).toBe(true)

    answer = () => {
      throw new TypeError("fetch failed")
    }
    await license.refreshAll()
    expect(entitled(license)).toBe(true)

    answer = () => denied("revoked")
    await license.refreshAll()
    expect(entitled(license)).toBe(false)
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ activated: false, message: expect.stringMatching(/revoked/) })
  })

  it.each([
    ["msp", 5, "Enterprise"],
    ["msp", 3, "Enterprise"],
    ["msp", 10, "Enterprise"],
    ["pro", 2, "Pro"],
  ] as const)("preserves a signed %s key for %i tenants across restart and refresh", async (plan, tenants, label) => {
    const claims = { plan, tenants }
    answer = () => granted("act-a", claims, claims)
    const active = service()
    await active.setKey("TEST-LICENSE-KEY", [TENANT])
    const check = (license: LicenseService) => {
      expect(license.status([TENANT])).toMatchObject({ plan, tenantLimit: tenants, tenants: [{ entitled: true, plan, tenants, source: "key" }] })
      const current = license.plan(TENANT)!
      expect(planLabel(current)).toBe(label)
      expect(feedbackPlanLabel(current)).toBe(label)
      expect(license.auditLogAllowed(TENANT)).toBe(true)
      for (const feature of Object.keys(FEATURE_PLAN) as Feature[]) {
        if (FEATURE_PLAN[feature] === "pro") expect(allows(current, feature), feature).toBe(true)
      }
      for (const feature of ["goldenStandards", "bulkActions", "crossTenant"] as const)
        expect(allows(current, feature), feature).toBe(plan === "msp")
    }
    check(active)
    const restarted = service()
    check(restarted)
    await restarted.refreshAll()
    expect(calls.map(call => call.action)).toContain("refresh")
    check(restarted)
  })

  it.each([true, null, 0, "false", {}])("rejects an invalid signed cisRemediation value %j", cisRemediation => {
    expect(decodeToken(token({ cisRemediation }), [publicKey])).toBeNull()
  })

  it.each([
    ["pro", undefined, true],
    ["pro", false, false],
    ["msp", false, true],
    ["msp", undefined, true],
  ] as const)("uses the signed %s cisRemediation claim %s after refresh, restart and offline", async (plan, cisRemediation, expected) => {
    const claims = { plan, tenants: plan === "pro" ? 2 : 5, cisRemediation }
    answer = () => granted("act-a", { plan }, claims)
    const active = service()
    await active.setKey("TEST-LICENSE-KEY", [TENANT])
    const check = async (license: LicenseService) => {
      const status = license.status([TENANT])
      const tenant = status.tenants[0]!
      expect(tenant.cisRemediation).toBe(cisRemediation)
      expect(status.cisRemediation).toBe(cisRemediation)
      expect(allowsCisRemediation(tenant.plan, tenant.cisRemediation)).toBe(expected)
      expect(license.cisRemediationAllowed(TENANT)).toBe(expected)
      for (const feature of Object.keys(FEATURE_PLAN) as Feature[]) {
        if (FEATURE_PLAN[feature] === "pro") expect(allows(tenant.plan!, feature), feature).toBe(true)
      }
      const gate = planGuard(id => license.requireEntitlement(id), undefined, undefined, id => license.cisRemediationAllowed(id))
      for (const action of ["plan", "preview", "approve", "apply", "retry", "list", "get", "rollback-apply"]) {
        const result = await gate(new Request("http://tenuvault.internal/api/cis-remediation", { method: "POST", body: JSON.stringify({ tenantId: TENANT, action }) }))
        if (expected || ["list", "get", "rollback-apply"].includes(action)) expect(result, action).toBeNull()
        else expect(await result?.json()).toMatchObject({ upgrade: "cisRemediation" })
      }
    }
    await check(active)
    await active.refreshAll()
    await check(active)
    const restarted = service()
    await check(restarted)
    answer = () => { throw new TypeError("offline") }
    await restarted.refreshAll()
    expect(restarted.status([TENANT]).offline).toBe(true)
    await check(restarted)
  })

  it.each([true, null, 0, "false", {}])("rejects an invalid signed auditLog value %j", auditLog => {
    expect(decodeToken(token({ auditLog }), [publicKey])).toBeNull()
  })

  it.each([
    ["pro", undefined, true],
    ["pro", false, false],
    ["msp", false, true],
    ["msp", undefined, true],
  ] as const)("uses the signed %s auditLog claim %s after refresh, restart and offline", async (plan, auditLog, expected) => {
    const claims = { plan, tenants: plan === "pro" ? 2 : 5, auditLog }
    answer = () => granted("act-a", { plan }, claims)
    const active = service()
    await active.setKey("TEST-LICENSE-KEY", [TENANT])
    const check = async (license: LicenseService) => {
      const status = license.status([TENANT])
      const tenant = status.tenants[0]!
      expect(tenant.auditLog).toBe(auditLog)
      expect(status.auditLog).toBe(auditLog)
      expect(allowsAuditLog(tenant.plan, tenant.auditLog)).toBe(expected)
      expect(license.auditLogAllowed(TENANT)).toBe(expected)
      for (const feature of Object.keys(FEATURE_PLAN) as Feature[]) {
        if (FEATURE_PLAN[feature] === "pro") expect(allows(tenant.plan!, feature), feature).toBe(true)
      }
      const gate = planGuard(id => license.requireEntitlement(id), undefined, id => license.auditLogAllowed(id))
      for (const path of ["audit/logs", "audit/stats", "audit/export", "audit/cleanup", "download-backup", "audit/log"]) {
        const body = { tenantId: TENANT, ...(path === "download-backup" ? { auditArchiveFormat: "json" } : {}) }
        const result = await gate(new Request("http://tenuvault.internal/api/" + path, { method: "POST", body: JSON.stringify(body) }))
        if (expected || path === "audit/log") expect(result, path).toBeNull()
        else {
          expect(result?.status, path).toBe(402)
          expect(await result?.json()).toMatchObject({ upgrade: "auditLog", error: expect.stringContaining("included in TenuVault Enterprise") })
        }
      }
    }
    await check(active)
    await active.refreshAll()
    await check(active)
    const restarted = service()
    await check(restarted)
    answer = () => { throw new TypeError("offline") }
    await restarted.refreshAll()
    expect(restarted.status([TENANT]).offline).toBe(true)
    await check(restarted)
  })

  it("follows refreshed audit access and an Enterprise key replacement immediately", async () => {
    const license = service()
    answer = () => granted("act-1")
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(license.auditLogAllowed(TENANT)).toBe(true)
    answer = () => granted("act-1", {}, { auditLog: false })
    await license.refreshAll()
    expect(license.auditLogAllowed(TENANT)).toBe(false)
    const enterprise = { plan: "msp", tenants: 3 }
    answer = ({ action }) => action === "activate" ? granted("act-2", enterprise, enterprise) : Response.json({ success: true })
    await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
    expect(license.auditLogAllowed(TENANT)).toBe(true)
    expect(license.status([TENANT]).tenants[0]?.auditLog).toBeUndefined()
    expect(service().auditLogAllowed(TENANT)).toBe(true)
  })

  it.each([undefined, false] as const)("honors the audit claim %s on a shared Pro key", async auditLog => {
    answer = () => granted("act-org", { source: "tenant" }, { auditLog })
    await expect(service().requireEntitlement(TENANT)).resolves.toBe("pro")
    const restarted = service()
    expect(restarted.status([TENANT]).tenants[0]?.auditLog).toBe(auditLog)
    expect(restarted.auditLogAllowed(TENANT)).toBe(auditLog !== false)
  })

  it("keeps an organization-shared Enterprise entitlement without a local key", async () => {
    const claims = { plan: "msp", tenants: 5 }
    answer = () => granted("act-org", { ...claims, source: "tenant" }, claims)
    await expect(service().requireEntitlement(TENANT)).resolves.toBe("msp")
    expect(service().status([TENANT])).toMatchObject({
      hasKey: false, tenants: [{ entitled: true, plan: "msp", tenants: 5, source: "tenant" }],
    })
  })

  it("picks up a plan and tenant quantity change for the same key on refresh", async () => {
    answer = () => granted("act-a", { plan: "pro", tenants: 2 }, { plan: "pro", tenants: 2 })
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(license.status([TENANT])).toMatchObject({ plan: "pro", tenantLimit: 2 })

    // The subscription is upgraded in the portal under the same key. The cached token is
    // still valid, so entitlement checks keep answering Pro without a service call.
    answer = () => granted("act-a", { plan: "msp", tenants: 5 }, { plan: "msp", tenants: 5 })
    const before = calls.length
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    expect(calls.length).toBe(before)

    await license.refreshAll()
    expect(license.status([TENANT])).toMatchObject({ plan: "msp", tenantLimit: 5 })
    expect(license.plan(TENANT)).toBe("msp")
  })

  it.each([200, 401, 403, 407, 502])("keeps the activation when a network intermediary returns HTML (%s)", async (status) => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    answer = () => new Response("<html>Access blocked</html>", { status, headers: { "Content-Type": "text/html" } })
    await license.refreshAll()
    expect(entitled(license)).toBe(true)
    expect(license.status([TENANT]).offline).toBe(true)
    expect(service().status([TENANT]).tenants[0]?.activated).toBe(true)
    answer = () => granted("act-a")
    await license.refreshAll()
    expect(license.status([TENANT]).offline).toBe(false)
  })

  it("treats a JSON block page with HTTP 200 as an outage, including during deactivation", async () => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    answer = () => Response.json({ error: "blocked" })
    await license.refreshAll()
    expect(entitled(license)).toBe(true)
    expect(license.status([TENANT]).offline).toBe(true)
    await expect(license.deactivate()).rejects.toThrow("invalid response")
    expect(entitled(license)).toBe(true)
    expect(license.status([TENANT]).hasKey).toBe(true)
    answer = () => Response.json({ success: true })
    await license.deactivate()
    expect(license.status([TENANT])).toMatchObject({ hasKey: false, offline: false })
  })

  it.each(["null", "[]", "{", '{"reason":"firewall_block"}'])("preserves the activation on an unrecognized JSON refusal: %s", async (body) => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    answer = () => new Response(body, { status: 403, headers: { "Content-Type": "application/json" } })
    await license.refreshAll()
    expect(entitled(license)).toBe(true)
    expect(license.status([TENANT]).offline).toBe(true)
  })

  it.each([
    ["net::ERR_CERT_AUTHORITY_INVALID", "trusted certificates"],
    ["net::ERR_PROXY_CONNECTION_FAILED", "proxy settings"],
    ["net::ERR_CONNECTION_TIMED_OUT", "timed out"],
    ["net::ERR_NAME_NOT_RESOLVED", "allow HTTPS"],
  ])("explains network failures without exposing request data: %s", async (code, guidance) => {
    answer = () => { throw new Error(`${code} secret-request-data`) }
    const license = service()
    await expect(license.setKey("TEST-LICENSE-KEY", [TENANT])).rejects.toThrow(guidance)
    await expect(license.setKey("TEST-LICENSE-KEY", [TENANT])).rejects.not.toThrow("secret-request-data")
  })

  it("does not keep a key that no signed-in tenant accepts", async () => {
    answer = () => denied("not_found")
    const license = service()
    await expect(license.setKey("TEST-LICENSE-KEY", [TENANT])).rejects.toThrow("not valid")
    expect(license.status([TENANT]).hasKey).toBe(false)
    await expect(license.setKey("short", [])).rejects.toThrow("valid license key")
  })

  it("rejects a token that does not verify without losing the cached one", async () => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    const other = generateKeyPairSync("ed25519").privateKey
    answer = () => Response.json({ token: token({ act: "act-a" }, other), activationId: "act-a" })
    await license.refreshAll()
    expect(entitled(license)).toBe(true)
  })

  it("refuses a different key while key activations exist", async () => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    await expect(license.setKey("OTHER-LICENSE-KEY", [TENANT])).rejects.toThrow("Deactivate this machine")
  })

  it("only licenses tenants by tenant ID", async () => {
    await expect(service().requireEntitlement("contoso.onmicrosoft.com")).rejects.toThrow("tenant ID")
    expect(calls).toHaveLength(0)
  })

  it("releases a removed tenant and keeps an activation the service could not release", async () => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])

    answer = () => Response.json({ reason: "upstream" }, { status: 502 })
    await expect(license.releaseTenant(TENANT)).rejects.toThrow("unavailable")
    expect(license.status([]).tenants[0]).toMatchObject({ tenantId: TENANT, activated: true, entitled: false })
    expect(license.status([])).toMatchObject({ keyState: "pending", plan: null, validUntil: null })

    answer = () => Response.json({ success: true })
    await license.releaseTenant(TENANT)
    expect(calls.at(-1)).toEqual({ action: "deactivate", body: { key: "TEST-LICENSE-KEY", activationId: "act-a" } })
    expect(license.status([]).tenants).toEqual([])
    expect(license.status([]).hasKey).toBe(true)
  })

  it("deactivates every tenant and forgets the key", async () => {
    answer = ({ body }) => granted(body.tenantId === TENANT ? "act-a" : "act-b", {}, { tenantId: body.tenantId })
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT, TENANT_B])
    answer = () => Response.json({ success: true })
    calls = []
    await license.deactivate()
    expect(calls.map((c) => c.body.activationId)).toEqual(["act-a", "act-b"])
    expect(license.status([TENANT])).toMatchObject({ hasKey: false, plan: null })
    expect(store.get("license.state")).toBeNull()
  })
})

describe("LicenseService mutation ordering", () => {
  it("serializes overlapping refreshes with the same activation ID", async () => {
    const license = service()
    answer = () => granted("act-a")
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    const older = deferred<Response>()
    const newer = deferred<Response>()
    const started = deferred<void>()
    answer = () => {
      started.resolve()
      return older.promise
    }
    const first = license.refreshAll()
    await started.promise
    const second = license.refreshAll()
    answer = () => newer.promise
    newer.resolve(granted("act-a"))
    expect(calls.filter(({ action }) => action === "refresh")).toHaveLength(1)
    older.resolve(denied("revoked"))
    await Promise.all([first, second])

    for (const current of [license, service()]) {
      expect(current.status([TENANT])).toMatchObject({ keyState: "active", keyMessage: null, tenants: [{ entitled: true, activated: true }] })
    }
    expect(JSON.parse(store.get("license.state")!).activations[TENANT].activationId).toBe("act-a")
  })

  it("keeps a queued organization refresh on the key chain if its activation becomes a key activation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(T0)
      const license = service()
      await license.setKey("TEST-LICENSE-KEY", [])
      answer = ({ action }) => action === "activate" ? denied("tenant_limit") : granted("act-org", { source: "tenant" })
      await license.requireEntitlement(TENANT)
      vi.setSystemTime(T0 + 15 * DAY)
      const organization = deferred<Response>()
      const key = deferred<Response>()
      const organizationStarted = deferred<void>()
      const keyStarted = deferred<void>()
      answer = ({ action, body }) => {
        if (action === "tenant") {
          organizationStarted.resolve()
          return organization.promise
        }
        if (action === "refresh" && body.tenantId === TENANT) {
          keyStarted.resolve()
          return key.promise
        }
        return granted(body.tenantId === TENANT ? "act-key" : "act-b", {}, { tenantId: body.tenantId })
      }
      const first = license.refreshAll()
      await organizationStarted.promise
      const saving = license.setKey("TEST-LICENSE-KEY", [TENANT])
      const queued = license.refreshAll()
      const other = license.requireEntitlement(TENANT_B)
      organization.resolve(granted("act-org", { source: "tenant" }, { exp: T0 / 1000 + 14 * 86400 }))
      await keyStarted.promise
      await Promise.resolve()
      expect(calls.some(({ body }) => body.tenantId === TENANT_B)).toBe(false)
      key.resolve(granted("act-key"))
      await Promise.all([first, saving, queued, other])
      for (const current of [license, service()]) {
        expect(current.status([TENANT, TENANT_B])).toMatchObject({ keyState: "active", keyMessage: null, tenants: [{ entitled: true, source: "key" }, { entitled: true, source: "key" }] })
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("applies a later legitimate refusal even when a prior refresh kept the activation ID", async () => {
    const license = service()
    answer = () => granted("act-a")
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    const older = deferred<Response>()
    const started = deferred<void>()
    answer = () => {
      started.resolve()
      return older.promise
    }
    const first = license.refreshAll()
    await started.promise
    const second = license.refreshAll()
    answer = () => denied("revoked")
    older.resolve(granted("act-a"))
    await Promise.all([first, second])
    for (const current of [license, service()]) {
      expect(current.status([TENANT])).toMatchObject({ keyState: "failed", keyMessage: expect.stringContaining("revoked"), tenants: [{ activated: false, entitled: false }] })
    }
    expect(calls.filter(({ action }) => action === "refresh")).toHaveLength(2)
  })

  it("applies tenant A's pending key refusal when tenant B is removed", async () => {
    const license = service()
    answer = ({ body }) => granted(body.tenantId === TENANT ? "act-a" : "act-b", {}, { tenantId: body.tenantId })
    await license.setKey("TEST-LICENSE-KEY", [TENANT, TENANT_B])
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ action, body }) => {
      if (action === "refresh" && body.tenantId === TENANT) {
        started.resolve()
        return response.promise
      }
      return Response.json({ success: true })
    }
    const refreshing = license.refreshAll()
    await started.promise
    await license.releaseTenant(TENANT_B)
    expect(license.status([]).tenants.map(({ tenantId }) => tenantId)).toEqual([TENANT])
    response.resolve(denied("revoked"))
    await refreshing
    for (const current of [license, service()]) {
      expect(current.status([TENANT])).toMatchObject({ keyState: "failed", keyMessage: expect.stringContaining("revoked"), tenants: [{ tenantId: TENANT, activated: false, entitled: false }] })
      expect(current.status([]).tenants).toEqual([])
    }
  })

  it("does not block an unrelated organization tenant's removal on tenant A's refresh", async () => {
    const license = service()
    answer = ({ body }) => granted(body.idToken === TENANT ? "act-a" : "act-b", { source: "tenant" }, { tenantId: body.idToken })
    const organization = service({ idToken: async (tenant) => tenant })
    await organization.requireEntitlement(TENANT)
    await organization.requireEntitlement(TENANT_B)
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ body }) => {
      if (body.action === "refresh" && body.idToken === TENANT) {
        started.resolve()
        return response.promise
      }
      return Response.json({ success: true })
    }
    const refreshing = organization.refreshAll()
    await started.promise
    await organization.releaseTenant(TENANT_B)
    expect(organization.status([]).tenants.map(({ tenantId }) => tenantId)).toEqual([TENANT])
    response.resolve(denied("revoked"))
    await refreshing
    for (const current of [organization, license, service()]) expect(current.status([]).tenants).toEqual([])
  })

  it.each([true, false])("completes deactivation concurrent with removal, success %s", async (success) => {
    const license = service()
    answer = ({ body }) => granted(body.tenantId === TENANT ? "act-a" : "act-b", {}, { tenantId: body.tenantId })
    await license.setKey("TEST-LICENSE-KEY", [TENANT, TENANT_B])
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ body }) => {
      if (body.activationId === "act-a") {
        started.resolve()
        return response.promise
      }
      return Response.json({ success: true })
    }
    const deactivating = license.deactivate()
    const outcome = success ? expect(deactivating).resolves.toBeUndefined() : expect(deactivating).rejects.toThrow("unavailable")
    await started.promise
    const removing = license.releaseTenant(TENANT_B)
    response.resolve(success ? Response.json({ success: true }) : Response.json({ reason: "upstream" }, { status: 502 }))
    await outcome
    await removing
    for (const current of [license, service()]) {
      expect(current.status([TENANT])).toMatchObject({ hasKey: !success, keyState: success ? "none" : "active", tenants: [{ activated: !success, entitled: !success }] })
    }
    if (success) expect(store.get("license.state")).toBeNull()
  })

  it.each(["success", "refusal"] as const)("does not claim Community for a removed tenant's stale organization activation %s", async (result) => {
    const license = service()
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = () => {
      started.resolve()
      return response.promise
    }
    const requesting = license.requireEntitlement(TENANT)
    const outcome = expect(requesting).rejects.toThrow("license state changed")
    await started.promise
    const removing = license.releaseTenant(TENANT)
    response.resolve(result === "success" ? granted("act-org", { source: "tenant" }) : denied("tenant_not_licensed"))
    await outcome
    await removing
    expect(store.get("license.communityTenant")).toBeNull()
    expect(store.get("license.state")).toBeNull()
    for (const current of [license, service()]) expect(current.status([])).toMatchObject({ communityTenantId: null, tenants: [] })
    answer = () => denied("tenant_not_licensed")
    await expect(license.requireEntitlement(TENANT_B)).resolves.toBe("community")
    expect(service().status([TENANT_B])).toMatchObject({ communityTenantId: TENANT_B })
  })

  it.each(["refresh", "activate", "organization"] as const)("waits for a pending %s success before deactivating and never resurrects it", async (action) => {
    const license = service()
    answer = () => granted("act-a")
    if (action !== "organization") await license.setKey("TEST-LICENSE-KEY", action === "refresh" ? [TENANT] : [])
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ action: request, body }) => {
      if (request === "deactivate" || body.action === "deactivate") return Response.json({ success: true })
      started.resolve()
      return response.promise
    }
    const requesting = action === "refresh" ? license.refreshAll() : license.requireEntitlement(TENANT)
    await started.promise
    let deactivated = false
    const deactivating = license.deactivate().then(() => { deactivated = true })
    await Promise.resolve()
    expect(deactivated).toBe(false)
    expect(calls.some(({ action: request, body }) => request === "deactivate" || body.action === "deactivate")).toBe(false)
    response.resolve(granted("act-late", action === "organization" ? { source: "tenant" } : {}))
    await requesting
    await deactivating
    for (const current of [license, service()]) {
      expect(current.status([TENANT])).toMatchObject({ hasKey: false, keyState: "none", keyMessage: null, tenants: [{ activated: false, entitled: false, message: null }] })
    }
    expect(store.get("license.state")).toBeNull()
  })

  it("does not carry a refused setKey result into a queued replacement", async () => {
    const license = service()
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ body }) => {
      if (body.key === "TEST-LICENSE-KEY") {
        started.resolve()
        return response.promise
      }
      return granted("act-b")
    }
    const saving = license.setKey("TEST-LICENSE-KEY", [TENANT])
    const outcome = expect(saving).rejects.toThrow("revoked")
    await started.promise
    const replacing = license.setKey("OTHER-LICENSE-KEY", [TENANT])
    response.resolve(denied("revoked"))
    await outcome
    await replacing
    for (const current of [license, service()]) expect(current.status([TENANT])).toMatchObject({ keyState: "active", keyMessage: null })
    expect(JSON.parse(store.get("license.state")!).activations[TENANT].activationId).toBe("act-b")
  })

  it("orders starting over with the same key after a pending activation", async () => {
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ action }) => {
      if (action === "tenant") return denied("tenant_not_licensed")
      started.resolve()
      return response.promise
    }
    const activating = license.requireEntitlement(TENANT)
    await started.promise
    const deactivating = license.deactivate()
    const saving = license.setKey("TEST-LICENSE-KEY", [])
    response.resolve(denied("revoked"))
    await expect(activating).resolves.toBe("community")
    await Promise.all([deactivating, saving])
    for (const current of [license, service()]) expect(current.status([])).toMatchObject({ keyState: "pending", keyMessage: null })
    answer = () => granted("act-new")
    await expect(license.requireEntitlement(TENANT, { retry: true })).resolves.toBe("pro")
  })

  it("allows a new sign-in after removal without reviving the old tenant request", async () => {
    const license = service()
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = () => {
      started.resolve()
      return response.promise
    }
    const old = license.requireEntitlement(TENANT)
    const outcome = expect(old).rejects.toThrow("license state changed")
    await started.promise
    const removing = license.releaseTenant(TENANT)
    const adding = license.checkNewTenant(TENANT)
    answer = () => granted("act-new", { source: "tenant" })
    response.resolve(granted("act-old", { source: "tenant" }))
    await outcome
    await removing
    await expect(adding).resolves.toBe("pro")
    expect(JSON.parse(store.get("license.state")!).activations[TENANT].activationId).toBe("act-new")
    expect(service().status([TENANT]).tenants[0]).toMatchObject({ entitled: true, source: "tenant" })
    expect(store.get("license.communityTenant")).toBeNull()
  })

  it("keeps a later removal in force when a new sign-in check is queued", async () => {
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = ({ body }) => {
      if (body.tenantId === TENANT) {
        started.resolve()
        return response.promise
      }
      return granted("act-b", {}, { tenantId: TENANT_B })
    }
    const activating = license.requireEntitlement(TENANT)
    await started.promise
    const adding = license.checkNewTenant(TENANT_B)
    const outcome = expect(adding).rejects.toThrow("license state changed")
    const removing = license.releaseTenant(TENANT_B)
    response.resolve(granted("act-a"))
    await activating
    await outcome
    await removing
    expect(calls.filter(({ body }) => body.tenantId === TENANT_B)).toHaveLength(0)
    expect(service().status([TENANT_B]).tenants.find(({ tenantId }) => tenantId === TENANT_B)).toMatchObject({ activated: false, entitled: false })
    expect(store.get("license.communityTenant")).toBeNull()
  })

  it("keeps a retry queued during release cancelled until a later explicit retry", async () => {
    const license = service()
    answer = () => granted("act-a")
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    const response = deferred<Response>()
    const started = deferred<void>()
    answer = () => {
      started.resolve()
      return response.promise
    }
    const releasing = license.releaseTenant(TENANT)
    await started.promise
    const retrying = license.requireEntitlement(TENANT, { retry: true })
    const outcome = expect(retrying).rejects.toThrow("license state changed")
    response.resolve(Response.json({ success: true }))
    await releasing
    await outcome
    for (const current of [license, service()]) {
      expect(current.status([TENANT])).toMatchObject({ keyState: "pending", keyMessage: null, communityTenantId: null, tenants: [{ activated: false, entitled: false }] })
    }
    answer = () => granted("act-new")
    await expect(license.requireEntitlement(TENANT, { retry: true })).resolves.toBe("pro")
    expect(service().status([TENANT])).toMatchObject({ keyState: "active", communityTenantId: null, tenants: [{ entitled: true }] })
  })

  it("checks current tenant presence after ID token and response body awaits", async () => {
    const present = new Set([TENANT])
    const idToken = deferred<string | null>()
    const license = service({ tenantPresent: (tenant) => present.has(tenant), idToken: () => idToken.promise })
    const requesting = license.requireEntitlement(TENANT)
    const outcome = expect(requesting).rejects.toThrow("license state changed")
    await Promise.resolve()
    present.delete(TENANT)
    idToken.resolve("id.token.value")
    await outcome
    expect(calls).toHaveLength(0)
    expect(store.get("license.communityTenant")).toBeNull()

    present.add(TENANT)
    const body = deferred<unknown>()
    const started = deferred<void>()
    answer = () => {
      const response = granted("act-org", { source: "tenant" })
      vi.spyOn(response, "json").mockImplementation(() => {
        started.resolve()
        return body.promise
      })
      return response
    }
    const retrying = license.requireEntitlement(TENANT)
    const retryOutcome = expect(retrying).rejects.toThrow("license state changed")
    await started.promise
    present.delete(TENANT)
    body.resolve({ token: fresh("act-org"), activationId: "act-org" })
    await retryOutcome
    expect(store.get("license.state")).toBeNull()
    expect(service().status([])).toMatchObject({ communityTenantId: null, tenants: [] })
  })
})

describe("LicenseService key outcomes", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(T0)
  })
  afterEach(() => vi.useRealTimers())

  it("keeps a saved key pending when the message only asks for a tenant sign-in", async () => {
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    const status = license.status([])
    expect(status.message).toBe("Sign in to a tenant to activate the license for it.")
    expect(licenseChipState(status)).toEqual({ label: "Key saved", tone: "neutral" })
    expect(status).toMatchObject({ keyState: "pending", keyMessage: null })
    expect(renderLicensePage(status)).toContain("License key saved")
    expect(service().status([])).toMatchObject({ keyState: "pending", keyMessage: null })
    expect(licenseChipState(service().status([]))).toEqual({ label: "Key saved", tone: "neutral" })
    expect(calls).toHaveLength(0)
  })

  it.each([
    ["not_found", /not valid/],
    ["revoked", /revoked/],
    ["disabled", /disabled/],
    ["expired", /expired/],
    ["tenant_not_licensed", /no license for this tenant/],
    ["activation_mismatch", /no longer activated/],
  ] as const)("remembers a %s key refusal after Community fallback and restart", async (reason, message) => {
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(license.status([TENANT]).plan).toBe("pro")
    answer = ({ action }) => denied(action === "tenant" ? "tenant_not_licensed" : reason)
    await license.refreshAll()
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    const status = license.status([TENANT])
    expect(licenseChipState(status)).toEqual({ label: "Inactive", tone: "inactive" })
    expect(status).toMatchObject({ hasKey: true, plan: null, message: null, keyState: "failed", keyMessage: expect.stringMatching(message) })
    expect(status.tenants[0]).toMatchObject({ activated: false, entitled: false, plan: "community", message: null })
    const markup = renderLicensePage(status)
    expect(markup).toContain("License key inactive")
    expect(markup).toContain(status.keyMessage)
    expect(service().status([TENANT])).toMatchObject({ keyState: "failed", keyMessage: status.keyMessage })
    expect(licenseChipState(service().status([TENANT]))).toEqual({ label: "Inactive", tone: "inactive" })
  })

  it.each(["expired", "revoked"])("records a %s refusal on a saved key's first activation", async (reason) => {
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    answer = ({ action }) => denied(action === "tenant" ? "tenant_not_licensed" : reason)
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    const status = license.status([TENANT])
    expect(status).toMatchObject({ keyState: "failed", keyMessage: expect.stringContaining(reason) })
    expect(licenseChipState(status)).toEqual({ label: "Inactive", tone: "inactive" })
    expect(service().status([TENANT])).toMatchObject({ keyState: "failed", keyMessage: status.keyMessage })
  })

  it("clears a refusal after a successful retry and forgets the outcome on deactivation", async () => {
    const license = service()
    expect(license.status([])).toMatchObject({ keyState: "none", keyMessage: null })
    await license.setKey("TEST-LICENSE-KEY", [])
    answer = () => denied("revoked")
    await license.requireEntitlement(TENANT)
    answer = () => granted("act-a")
    await license.retry([TENANT])
    expect(license.status([TENANT])).toMatchObject({ keyState: "active", keyMessage: null, plan: "pro" })
    expect(licenseChipState(license.status([TENANT]))).toEqual({ label: "Pro", tone: "neutral" })
    expect(service().status([TENANT])).toMatchObject({ keyState: "active", keyMessage: null })
    answer = () => Response.json({ success: true })
    await license.deactivate()
    expect(license.status([TENANT])).toMatchObject({ keyState: "none", keyMessage: null })
  })

  it("retains a refusal when activation of an already saved key fails", async () => {
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    answer = () => denied("expired")
    await expect(license.setKey("TEST-LICENSE-KEY", [TENANT])).rejects.toThrow("expired")
    expect(service().status([TENANT])).toMatchObject({ hasKey: true, keyState: "failed", keyMessage: "This license key has expired." })
  })

  it("does not save a new refused key and clears the refusal when a different key is saved", async () => {
    const license = service()
    answer = () => denied("expired")
    await expect(license.setKey("TEST-LICENSE-KEY", [TENANT])).rejects.toThrow("expired")
    expect(service().status([TENANT])).toMatchObject({ hasKey: false, keyState: "none", keyMessage: null })
    await license.setKey("TEST-LICENSE-KEY", [])
    await license.requireEntitlement(TENANT)
    await license.setKey("OTHER-LICENSE-KEY", [])
    expect(service().status([])).toMatchObject({ keyState: "pending", keyMessage: null })
  })

  it("keeps a valid cached key active during an outage and distinguishes expired verification from pending activation", async () => {
    const license = service()
    answer = () => granted("act-a")
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    answer = () => { throw new TypeError("fetch failed") }
    await license.refreshAll()
    expect(license.status([TENANT])).toMatchObject({ keyState: "active", keyMessage: null, offline: true })
    vi.setSystemTime(T0 + 15 * DAY)
    const status = license.status([TENANT])
    expect(status).toMatchObject({ keyState: "failed", keyMessage: expect.stringContaining("could not be verified") })
    expect(licenseChipState(status)).toEqual({ label: "Inactive", tone: "inactive" })
  })
})

describe("LicenseService organization licenses", () => {
  it("licenses a tenant without a key through the organization license", async () => {
    answer = () => granted("act-org", { source: "tenant", displayKey: "****ABCDEF" })
    const license = service()
    await license.requireEntitlement(TENANT)
    expect(calls).toEqual([
      { action: "health", body: {} },
      {
        action: "tenant",
        body: expect.objectContaining({ idToken: "id.token.value", installId: INSTALL, action: "activate" }),
      },
    ])
    expect(calls[1]!.body).not.toHaveProperty("key")
    const status = service().status([TENANT])
    expect(status).toMatchObject({ hasKey: false, keyHint: null, plan: null })
    expect(status.tenants[0]).toMatchObject({ entitled: true, source: "tenant", displayKey: "****ABCDEF", shared: null })
  })

  it("adds a sixth organization installation on Community and retries when a slot is free", async () => {
    answer = () => denied("install_limit")
    const license = service()
    await expect(license.checkNewTenant(TENANT)).resolves.toBe("community")
    expect(license.status([TENANT]).tenants[0]).toMatchObject({
      entitled: false, activated: false, plan: "community", message: expect.stringContaining("5 active installations"),
    })
    const restarted = service()
    const status = restarted.status([TENANT])
    expect(status.tenants[0]?.message).toContain("5 active installations")
    expect(renderLicensePage(status)).toContain("Deactivate an installation you no longer use")
    answer = () => { throw new Error("Offline") }
    await expect(restarted.requireEntitlement(TENANT)).resolves.toBe("community")
    expect(restarted.status([TENANT]).tenants[0]?.message).toContain("5 active installations")
    answer = () => denied("install_limit")
    await expect(restarted.checkNewTenant(TENANT_B)).rejects.toThrow(/Community/)
    answer = () => granted("act-org", { source: "tenant" })
    await expect(restarted.requireEntitlement(TENANT, { retry: true })).resolves.toBe("pro")
    expect(service().status([TENANT]).tenants[0]).toMatchObject({ entitled: true, source: "tenant", message: null })
    expect(JSON.parse(store.get("license.tenantTrials")!)[TENANT]).not.toHaveProperty("organizationLimitAt")
  })

  it("uses Community, without a tenant message, when the tenant has no organization license", async () => {
    answer = () => denied("tenant_not_licensed")
    const license = service()
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: false, plan: "community", message: null })
  })

  it("refreshes a tenant activation with a fresh ID token, and keeps it without one", async () => {
    answer = () => granted("act-org", { source: "tenant" })
    await service().requireEntitlement(TENANT)
    calls = []
    await service({ idTokenValue: null }).refreshAll()
    expect(calls).toHaveLength(0)
    expect(entitled(service({ idTokenValue: null }))).toBe(true)

    await service().refreshAll()
    expect(calls).toEqual([
      { action: "health", body: {} },
      { action: "tenant", body: expect.objectContaining({ action: "refresh", activationId: "act-org" }) },
    ])

    answer = () => denied("tenant_not_licensed")
    await service().refreshAll()
    expect(entitled(service())).toBe(false)
  })

  it("releases a tenant activation through the organization license route", async () => {
    const KEY_ID = "5a0e2f6c-8a41-4a8e-9b33-0c6e2d1f7a10"
    answer = () => granted("act-org", { source: "tenant", licenseKeyId: KEY_ID })
    const license = service()
    await license.requireEntitlement(TENANT)
    answer = () => Response.json({ success: true })
    await license.deactivate()
    expect(calls.at(-1)).toEqual({
      action: "tenant",
      body: expect.objectContaining({ action: "deactivate", activationId: "act-org", licenseKeyId: KEY_ID }),
    })
    expect(entitled(license)).toBe(false)
  })

  it("forgets an organization activation it cannot release after the tenant was removed", async () => {
    answer = () => granted("act-org", { source: "tenant" })
    await service().requireEntitlement(TENANT)
    const signedOut = service({ idTokenValue: null })
    await signedOut.releaseTenant(TENANT)
    expect(signedOut.status([]).tenants).toEqual([])
  })

  it("deactivates the machine when an organization activation cannot be released without a sign-in", async () => {
    answer = () => granted("act-org", { source: "tenant" })
    await service().requireEntitlement(TENANT)
    const signedOut = service({ idTokenValue: null })
    await signedOut.deactivate()
    expect(signedOut.status([]).tenants).toEqual([])
  })

  it("lets the key holder share the license and remembers the choice", async () => {
    answer = ({ action, body }) =>
      action === "activate" ? granted("act-key", { shared: false }) : granted("act-key", { shared: body.shareWithTenant })
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(calls[0]!.body).not.toHaveProperty("shareWithTenant")
    expect(calls[0]!.body).toMatchObject({ clientId: APP_ID, idToken: "id.token.value" })
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ source: "key", shared: false })

    await license.setShared(TENANT, true)
    expect(license.status([TENANT]).tenants[0]!.shared).toBe(true)
    expect(calls.at(-1)).toMatchObject({
      action: "refresh",
      body: { shareWithTenant: true, key: "TEST-LICENSE-KEY", clientId: APP_ID, idToken: "id.token.value" },
    })
    await license.refreshAll()
    expect(calls.at(-1)!.body.shareWithTenant).toBe(true)
  })

  it("sends the tenant's client ID set without Start now fields when sharing", async () => {
    answer = ({ action, body }) => {
      if (action === "health") return Response.json({ organizationLicenses: { clientIdSets: true } })
      if (action === "activate") return granted("act-key", { shared: false })
      return granted("act-key", { shared: body.shareWithTenant, allowedClientIds: body.allowedClientIds })
    }
    const license = service({ clientId: () => TENUVAULT_CLIENT_ID, ownClientId: () => APP_ID.toUpperCase() })
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(calls.map(call => call.action)).toEqual(["health", "activate"])
    expect(calls.at(-1)?.body).toMatchObject({ clientId: TENUVAULT_CLIENT_ID, publicClientProof: "id.token.value", allowedClientIds: [APP_ID, TENUVAULT_CLIENT_ID] })
    expect(calls.at(-1)?.body).not.toHaveProperty("idToken")
    expect(calls.at(-1)?.body).not.toHaveProperty("allowGraphCli")
    await license.setShared(TENANT, true)
    expect(calls.at(-1)?.body).toMatchObject({ allowedClientIds: [APP_ID, TENUVAULT_CLIENT_ID] })
    expect(calls.at(-1)?.body).not.toHaveProperty("allowGraphCli")
    await license.refreshAll()
    expect(calls.findLast(call => call.action === "refresh")?.body).not.toHaveProperty("allowGraphCli")
  })

  it("uses the legacy contract without replacing an own registration after changing to the TenuVault app", async () => {
    let registeredClient: unknown
    let clientId = APP_ID
    answer = ({ action, body }) => {
      if (action === "health") return Response.json({ organizationLicenses: { ok: true } })
      if (["allowedClientIds", "allowGraphCli", "publicClientProof"].some(field => field in body)) return Response.json({ error: "Unknown field" }, { status: 400 })
      if (body.idToken) {
        registeredClient = body.clientId
        return granted("act-key", { shared: true })
      }
      return granted("act-key", { shared: false, sharedReason: "sign_in_required" })
    }
    const license = service({ clientId: () => clientId, ownClientId: () => APP_ID })
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(calls.at(-1)?.body).toMatchObject({ clientId: APP_ID, idToken: "id.token.value" })
    clientId = TENUVAULT_CLIENT_ID
    await license.refreshAll()
    expect(calls.at(-1)?.body).toMatchObject({ shareWithTenant: true })
    expect(calls.at(-1)?.body).not.toHaveProperty("idToken")
    expect(calls.at(-1)?.body).not.toHaveProperty("clientId")
    expect(registeredClient).toBe(APP_ID)
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: true, shared: true })
  })

  it("keeps the existing organization activation until the key holder shares the replacement registration", async () => {
    const replacement = "4c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
    let clientId = APP_ID
    let sharedClient = APP_ID
    let released = false
    answer = ({ action, body }) => {
      if (action === "health") return Response.json({})
      if (body.idToken !== sharedClient) {
        if (body.action === "refresh" && body.activationId === "act-org") released = true
        return denied("tenant_not_licensed")
      }
      return granted("act-org", { source: "tenant", licenseKeyId: "5a0e2f6c-8a41-4a8e-9b33-0c6e2d1f7a10" })
    }
    const open = () => service({ clientId: () => clientId, idToken: async () => clientId })
    const license = open()
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    const cached = license.entitlementToken(TENANT)
    clientId = replacement
    const restarted = open()
    await restarted.refreshAll()
    expect(released).toBe(false)
    expect(restarted.entitlementToken(TENANT)).toBe(cached)
    expect(restarted.status([TENANT]).tenants[0]).toMatchObject({ organizationRenewalPending: true })
    expect(calls.at(-1)?.body).toMatchObject({ action: "activate", idToken: replacement })
    expect(calls.at(-1)?.body).not.toHaveProperty("activationId")

    sharedClient = replacement
    await restarted.refreshAll()
    expect(restarted.status([TENANT]).tenants[0]?.organizationRenewalPending).toBeFalsy()
    await open().refreshAll()
    expect(calls.at(-1)?.body).toMatchObject({ action: "refresh", activationId: "act-org", idToken: replacement })
  })

  it("keeps the existing organization activation until the key holder shares with the TenuVault app", async () => {
    answer = ({ action, body }) => {
      if (action === "health") return Response.json({ organizationLicenses: { clientIdSets: true } })
      if (action === "tenant" && body.action === "activate") return granted("act-org", { source: "tenant" })
      return denied("tenant_not_licensed")
    }
    const license = service({ clientId: () => APP_ID })
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    const cached = license.entitlementToken(TENANT)

    const restarted = service({ clientId: () => TENUVAULT_CLIENT_ID })
    await restarted.refreshAll()
    expect(calls.at(-1)).toMatchObject({
      action: "tenant",
      body: { action: "refresh", activationId: "act-org", publicClientProof: "id.token.value" },
    })
    expect(restarted.entitlementToken(TENANT)).toBe(cached)
    expect(restarted.status([TENANT]).tenants[0]).toMatchObject({ organizationRenewalPending: true })
  })

  it("records the original client of a pre-upgrade organization activation before switching", async () => {
    answer = () => granted("act-org", { source: "tenant" })
    await service().requireEntitlement(TENANT)
    const state = JSON.parse(store.get("license.state")!)
    delete state.activations[TENANT].organizationClientId
    store.set("license.state", JSON.stringify(state))

    service().rememberOrganizationClient(TENANT, APP_ID)
    const replacement = "4c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
    const restarted = service({ clientId: () => replacement })
    expect(restarted.status([TENANT]).tenants[0]?.organizationRenewalPending).toBe(true)
    restarted.rememberOrganizationClient(TENANT, replacement)
    expect(restarted.status([TENANT]).tenants[0]?.organizationRenewalPending).toBe(true)
  })

  it("keeps a cached organization entitlement when the old server cannot renew it for the current client", async () => {
    let clientId = APP_ID
    let capable = false
    answer = ({ action, body }) => {
      if (action === "health") return Response.json({ organizationLicenses: { clientIdSets: capable } })
      if (action === "tenant" && body.action === "activate") return granted("act-tenant")
      if (action === "tenant" && body.action === "refresh" && capable) return granted("act-tenant")
      return denied("tenant_not_licensed")
    }
    const license = service({ clientId: () => clientId, ownClientId: () => APP_ID })
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    clientId = TENUVAULT_CLIENT_ID
    await license.refreshAll()
    expect(calls.map(call => call.action)).toEqual(["health", "tenant"])
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: true, source: "tenant" })
    capable = true
    vi.setSystemTime(Date.now() + 120_000)
    await license.refreshAll()
    expect(calls.at(-1)).toMatchObject({ action: "tenant", body: { action: "refresh", publicClientProof: "id.token.value" } })
    expect(calls.at(-1)?.body).not.toHaveProperty("idToken")
    capable = false
    answer = ({ body }) => body.idToken ? denied("tenant_not_licensed") : Response.json({ error: "Invalid request" }, { status: 400 })
    await license.refreshAll()
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: true, source: "tenant" })
  })

  it("protects the existing mapping if a legacy server strips fields after positive discovery", async () => {
    let registeredClient: unknown = APP_ID
    answer = ({ action, body }) => {
      if (action === "health") return Response.json({ organizationLicenses: { clientIdSets: true } })
      if (body.idToken) registeredClient = body.clientId
      return granted("act-key", { shared: false, sharedReason: "sign_in_required" })
    }
    const license = service({ clientId: () => TENUVAULT_CLIENT_ID, ownClientId: () => APP_ID })
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    expect(registeredClient).toBe(APP_ID)
    expect(entitled(license)).toBe(true)
  })

  it("explains the own-registration requirement when public proof cannot establish sharing", async () => {
    answer = ({ action }) => action === "health"
      ? Response.json({ organizationLicenses: { clientIdSets: true } })
      : granted("act-key", { shared: false, sharedReason: "sign_in_required" })
    const license = service({ clientId: () => TENUVAULT_CLIENT_ID, ownClientId: () => APP_ID })
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    await expect(license.setShared(TENANT, true)).rejects.toThrow("To start sharing, sign in with your own app registration")
    expect(calls.at(-1)?.body).toMatchObject({ publicClientProof: "id.token.value", shareWithTenant: true })
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: true, shareNeedsSignIn: true })
  })

  it("reports a sharing change the service could not store", async () => {
    answer = ({ action }) => (action === "activate" ? granted("act-key", { shared: true }) : granted("act-key"))
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    await expect(license.setShared(TENANT, false)).rejects.toThrow("could not be saved")
    expect(license.status([TENANT]).tenants[0]!.shared).toBe(true)
  })

  it("keeps the sharing choice when the service needs a fresh sign-in", async () => {
    answer = ({ action, body }) =>
      // Like the service: sharing needs a sign-in, stopping does not.
      action === "activate" || body.idToken || body.shareWithTenant === false
        ? granted("act-key", { shared: body.shareWithTenant ?? true })
        : granted("act-key", { shared: false, sharedReason: "sign_in_required" })
    await service().setKey("TEST-LICENSE-KEY", [TENANT])
    // A background refresh without a sign-in does not turn sharing off.
    await service({ idTokenValue: null }).refreshAll()
    expect(calls.at(-1)!.body).toMatchObject({ shareWithTenant: true })
    expect(calls.at(-1)!.body).not.toHaveProperty("idToken")
    expect(service({ idTokenValue: null }).status([TENANT]).tenants[0]).toMatchObject({ shared: true, shareNeedsSignIn: true })
    await expect(service({ idTokenValue: null }).setShared(TENANT, true)).rejects.toThrow("Sign in to this tenant again")
    const markup = renderLicensePage(service({ idTokenValue: null }).status([TENANT]))
    expect(markup).toContain("Settings &gt; Sign-in</a>")
    expect(markup).not.toContain("Sign-in and access")
    // Stopping needs no sign-in and sends no token.
    await service({ idTokenValue: null }).setShared(TENANT, false)
    expect(calls.at(-1)!.body).toMatchObject({ shareWithTenant: false })
    expect(calls.at(-1)!.body).not.toHaveProperty("idToken")
    await service().refreshAll()
    expect(service().status([TENANT]).tenants[0]).toMatchObject({ shared: false, shareNeedsSignIn: false })
  })

  it("falls back to the organization license when the key is refused for the tenant", async () => {
    answer = ({ action }) => (action === "activate" ? denied("tenant_limit") : granted("act-org", { source: "tenant" }))
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    await license.requireEntitlement(TENANT)
    expect(calls.map((call) => call.action)).toEqual(["activate", "health", "tenant"])
    expect(license.status([TENANT])).toMatchObject({ hasKey: true, plan: null })
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: true, source: "tenant" })
  })

  it("shows organization coverage in the title while keeping a refused key in its warning", async () => {
    answer = ({ action }) => action === "activate" ? denied("revoked") : granted("act-org", { source: "tenant" })
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    await license.requireEntitlement(TENANT)
    const status = license.status([TENANT])
    expect(licenseChipState(status)).toEqual({ label: "Organization", tone: "neutral" })
    expect(status).toMatchObject({ keyState: "failed", keyMessage: "This license has been revoked. Check your subscription." })
    const markup = renderLicensePage(status)
    expect(markup).toContain("Licensed through your organization")
    expect(markup).not.toContain("License key inactive")
    expect(markup).not.toContain("Your saved key is not active.")
    expect(markup).toContain(status.keyMessage)
  })

  it.each(["expired", "unverifiable"] as const)("shows an inactive organization title and description for an %s activation", async (state) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(T0)
      answer = () => granted("act-org", { source: "tenant" })
      const license = service()
      await license.requireEntitlement(TENANT)
      expect(licenseUi.licensePageTitle(license.status([TENANT]))).toBe("Licensed through your organization")
      if (state === "expired") vi.setSystemTime(T0 + 15 * DAY)
      const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()
      const current = state === "expired" ? license : service({ publicKey: wrongKey })
      for (const status of [current.status([TENANT]), service(state === "unverifiable" ? { publicKey: wrongKey } : {}).status([TENANT])]) {
        expect(status).toMatchObject({ hasKey: false, tenants: [{ activated: true, entitled: false }] })
        expect(licenseChipState(status)).toEqual({ label: "Inactive", tone: "inactive" })
        expect(licenseUi.licensePageTitle(status)).toBe("Organization license inactive")
        const markup = renderLicensePage(status)
        expect(markup).toContain("Organization license inactive")
        expect(markup).toContain("Your organization license is not currently active.")
        expect(markup).not.toContain("Licensed through your organization</")
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("offers key replacement while a key is active, trial flag or not", async () => {
    // A trial key the service failed to flag as a trial is indistinguishable from a paid key
    // here; without an in-place swap the buyer could not enter the paid key they just bought.
    answer = () => granted("act-a")
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [TENANT])
    const status = license.status([TENANT])
    expect(status).toMatchObject({ hasKey: true, trial: false, keyState: "active" })
    expect(renderLicensePage(status)).toContain("Use a different key")
  })

  it("keeps the key's refusal when the tenant has no organization license", async () => {
    answer = ({ action }) => (action === "activate" ? denied("tenant_limit") : denied("tenant_not_licensed"))
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow("maximum number of tenants")
  })
})

describe("LicenseService without a sign-in", () => {
  it("uses Community when there is no key and no sign-in to check an organization license", async () => {
    await expect(service({ idTokenValue: null }).requireEntitlement(TENANT)).resolves.toBe("community")
    expect(calls).toHaveLength(0)
  })

  it("reports the key's refusal when no sign-in is available for the organization license", async () => {
    answer = () => denied("tenant_limit")
    const license = service({ idTokenValue: null })
    await license.setKey("TEST-LICENSE-KEY", [])
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow("maximum number of tenants")
  })
})

describe("LicenseService Community plan", () => {
  it("covers one tenant without a license and refuses a second", async () => {
    answer = () => denied("tenant_not_licensed")
    const license = service()
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    await expect(license.requireEntitlement(TENANT_B)).rejects.toThrow(`Community covers one tenant, and it is used for tenant ${TENANT}`)
    await expect(license.requireEntitlement(TENANT_B)).rejects.toMatchObject({ code: "community_tenant_limit", tenantId: TENANT })
    expect(license.plan(TENANT)).toBe("community")
    expect(license.plan(TENANT_B)).toBeNull()
    expect(license.status([TENANT, TENANT_B])).toMatchObject({ communityTenantId: TENANT })
  })

  it("frees Community for another tenant when its tenant is removed", async () => {
    answer = () => denied("tenant_not_licensed")
    const license = service()
    await license.requireEntitlement(TENANT)
    await license.releaseTenant(TENANT)
    await expect(license.requireEntitlement(TENANT_B)).resolves.toBe("community")
  })

  it("keeps an idempotent release of an unknown tenant from blocking first Community use", async () => {
    const license = service({ idTokenValue: null })
    await license.releaseTenant(TENANT)
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    expect(calls).toHaveLength(0)
    expect(service().status([TENANT])).toMatchObject({ communityTenantId: TENANT, tenants: [{ plan: "community" }] })
  })

  it("allows a fresh Community check without a sign-in after a tenant was removed", async () => {
    const license = service({ idTokenValue: null })
    await expect(license.checkNewTenant(TENANT)).resolves.toBe("community")
    await license.releaseTenant(TENANT)
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow("license state changed")
    expect(store.get("license.communityTenant")).toBeNull()
    await expect(license.requireEntitlement(TENANT, { retry: true })).resolves.toBe("community")
    expect(calls.filter(call => call.action !== "health")).toHaveLength(0)
    expect(service({ idTokenValue: null }).status([TENANT])).toMatchObject({ communityTenantId: TENANT, tenants: [{ plan: "community" }] })
  })

  it("retains cached Community access during explicit use without forcing a key retry", async () => {
    const license = service()
    await license.setKey("TEST-LICENSE-KEY", [])
    answer = ({ action }) => denied(action === "tenant" ? "tenant_not_licensed" : "expired")
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    const checks = calls.length
    answer = () => { throw new TypeError("fetch failed") }
    await expect(license.checkNewTenant(TENANT, { retry: false })).resolves.toBe("community")
    expect(calls).toHaveLength(checks)
    expect(service().status([TENANT])).toMatchObject({ keyState: "failed", communityTenantId: TENANT, tenants: [{ plan: "community" }] })
  })

  it("works offline without a key", async () => {
    answer = () => {
      throw new TypeError("fetch failed")
    }
    await expect(service().requireEntitlement(TENANT)).resolves.toBe("community")
  })

  it("checks a Community tenant for a new license only now and then, or when asked", async () => {
    answer = () => denied("tenant_not_licensed")
    const license = service()
    await license.requireEntitlement(TENANT)
    const checks = calls.length
    await license.requireEntitlement(TENANT)
    expect(calls).toHaveLength(checks)
    answer = () => granted("act-org", { source: "tenant" })
    await expect(license.requireEntitlement(TENANT, { retry: true })).resolves.toBe("pro")
  })

  it("falls back to Community when the license ends", async () => {
    storeLicense(token({ exp: Math.floor(Date.now() / 1000) - 60 }))
    answer = () => denied("revoked")
    await expect(service().requireEntitlement(TENANT)).resolves.toBe("community")
  })

  it("never downgrades a paid tenant because the licensing service is unreachable", async () => {
    storeLicense(token({ exp: Math.floor(Date.now() / 1000) - 60 }))
    answer = () => {
      throw new TypeError("fetch failed")
    }
    await expect(service().requireEntitlement(TENANT)).rejects.toThrow()
  })

  it("keeps a key's tenant limit as an error instead of using Community", async () => {
    answer = () => denied("tenant_limit")
    const license = service({ idTokenValue: null })
    await license.setKey("TEST-LICENSE-KEY", [])
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow("maximum number of tenants")
  })
})

describe("LicenseService key replacement", () => {
  const trialToken = () => fresh("act-1", { v: 2, keyExp: Math.floor(Date.now() / 1000) + 20 * 86400, trial: true })

  it("keeps the trial key and its activation when the new key is refused", async () => {
    storeLicense(trialToken())
    answer = ({ action }) => (action === "activate" ? denied("not_found") : Response.json({ success: true }))
    const license = service()
    await expect(license.replaceKey("TENU-PAID-KEY-0001", [TENANT])).rejects.toThrow()
    expect(calls.map(({ action }) => action)).toEqual(["activate"])
    expect(calls[0]!.body.key).toBe("TENU-PAID-KEY-0001")
    const status = license.status([TENANT])
    expect(status).toMatchObject({ hasKey: true, keyHint: "****-KEY", trial: true })
    expect(entitled(license)).toBe(true)
    expect(JSON.parse(store.get("license.state")!).key).toBe("TEST-LICENSE-KEY")
  })

  it("activates the new key first, then releases the trial key", async () => {
    storeLicense(trialToken())
    answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ success: true }))
    const license = service()
    await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
    expect(calls.map(({ action, body }) => `${action}:${String(body.key)}`)).toEqual([
      "activate:TENU-PAID-KEY-0001",
      "deactivate:TEST-LICENSE-KEY",
    ])
    expect(calls[1]!.body.activationId).toBe("act-1")
    const status = license.status([TENANT])
    expect(status).toMatchObject({ keyHint: "****0001", trial: false, trialEndsAt: null })
    expect(entitled(license)).toBe(true)
    expect(JSON.parse(store.get("license.state")!)).toMatchObject({ key: "TENU-PAID-KEY-0001", activations: { [TENANT]: { activationId: "act-2" } } })
  })

  it("switches even when the trial activation cannot be released", async () => {
    storeLicense(trialToken())
    answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ reason: "upstream" }, { status: 502 }))
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const license = service()
    await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
    expect(license.status([TENANT]).keyHint).toBe("****0001")
    vi.restoreAllMocks()
  })

  it("changes nothing when the new key does not cover every tenant the trial key covers", async () => {
    store.set("license.state", JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: {
        [TENANT]: { activationId: "act-1", token: trialToken() },
        [TENANT_B]: { activationId: "act-b", token: fresh("act-b", { v: 2, tenantId: TENANT_B, keyExp: Math.floor(Date.now() / 1000) + 20 * 86400, trial: true }) },
      },
    }))
    answer = ({ action, body }) =>
      action === "activate"
        ? body.tenantId === TENANT ? granted("act-2") : denied("tenant_limit")
        : Response.json({ success: true })
    const license = service()
    // Only one tenant is signed in; the other one's trial activation is covered too.
    await expect(license.replaceKey("TENU-PAID-KEY-0001", [TENANT])).rejects.toThrow()
    expect(calls.map(({ action, body }) => `${action}:${String(body.tenantId ?? body.activationId)}:${String(body.key)}`)).toEqual([
      `activate:${TENANT}:TENU-PAID-KEY-0001`,
      `activate:${TENANT_B}:TENU-PAID-KEY-0001`,
      "deactivate:act-2:TENU-PAID-KEY-0001",
    ])
    const saved = JSON.parse(store.get("license.state")!)
    expect(saved.key).toBe("TEST-LICENSE-KEY")
    expect(Object.keys(saved.activations).sort()).toEqual([TENANT, TENANT_B].sort())
    expect(entitled(license, TENANT_B)).toBe(true)
  })

  it("refuses a signed token that would not be accepted, before releasing anything", async () => {
    storeLicense(trialToken())
    const expired = token({ act: "act-2", iat: Math.floor(Date.now() / 1000) - 20 * 86400, exp: Math.floor(Date.now() / 1000) - 60 })
    answer = ({ action }) => (action === "activate" ? Response.json({ token: expired, activationId: "act-2", plan: "pro" }) : Response.json({ success: true }))
    const license = service()
    // Freshly issued but already expired: only a clock far ahead explains that.
    await expect(license.replaceKey("TENU-PAID-KEY-0001", [TENANT])).rejects.toThrow("This computer's clock is ahead")
    expect(calls.filter(({ action, body }) => action === "deactivate" && body.key === "TEST-LICENSE-KEY")).toHaveLength(0)
    expect(JSON.parse(store.get("license.state")!).key).toBe("TEST-LICENSE-KEY")
    expect(entitled(license)).toBe(true)
  })

  it("leaves a signed-in tenant licensed through its organization as it is", async () => {
    store.set("license.state", JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: {
        [TENANT]: { activationId: "act-1", token: trialToken() },
        [TENANT_B]: { activationId: "act-org", source: "tenant", token: fresh("act-org", { tenantId: TENANT_B }) },
      },
    }))
    answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ success: true }))
    const license = service()
    await license.replaceKey("TENU-PAID-KEY-0001", [TENANT, TENANT_B])
    expect(calls.map(({ action, body }) => `${action}:${String(body.tenantId ?? body.activationId)}`)).toEqual([
      `activate:${TENANT}`,
      "deactivate:act-1",
    ])
    const saved = JSON.parse(store.get("license.state")!)
    expect(saved.activations[TENANT_B]).toMatchObject({ activationId: "act-org", source: "tenant" })
    expect(saved.activations[TENANT]).toMatchObject({ activationId: "act-2" })
  })

  // Task 6: replacing a key must not change who else in the tenant is licensed until it is saved.
  describe("sharing", () => {
    const storeShared = (shared: boolean) => store.set("license.state", JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: { [TENANT]: { activationId: "act-1", token: trialToken(), shared } },
    }))
    const activations = () => calls.filter(({ action }) => action === "activate")

    it("stages the new key without sharing, then moves the tenant's sharing to it", async () => {
      storeShared(true)
      answer = ({ action, body }) =>
        action === "activate" ? granted("act-2", { shared: false })
          : action === "refresh" ? granted("act-2", { shared: body.shareWithTenant === true })
            : Response.json({ success: true })
      const license = service()
      await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
      expect(activations()[0]!.body).toMatchObject({ key: "TENU-PAID-KEY-0001", shareWithTenant: false })
      expect(activations()[0]!.body.idToken).toBeUndefined()
      expect(calls.map(({ action, body }) => `${action}:${String(body.key)}`)).toEqual([
        "activate:TENU-PAID-KEY-0001",
        "refresh:TENU-PAID-KEY-0001",
        "deactivate:TEST-LICENSE-KEY",
      ])
      expect(calls[1]!.body).toMatchObject({ shareWithTenant: true, idToken: "id.token.value", clientId: APP_ID })
      expect(license.status([TENANT]).tenants[0]!.shared).toBe(true)
    })

    it("keeps an opt-out through the swap without publishing anything", async () => {
      storeShared(false)
      answer = ({ action }) => (action === "activate" ? granted("act-2", { shared: false }) : Response.json({ success: true }))
      const license = service()
      await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
      expect(calls.map(({ action }) => action)).toEqual(["activate", "deactivate"])
      expect(JSON.parse(store.get("license.state")!).activations[TENANT]).toMatchObject({ activationId: "act-2", shared: false })
    })

    it("keeps the sharing choice when publishing it fails, so the next refresh retries", async () => {
      storeShared(true)
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      answer = ({ action }) =>
        action === "activate" ? granted("act-2", { shared: false })
          : action === "refresh" ? Response.json({ reason: "upstream" }, { status: 502 })
            : Response.json({ success: true })
      const license = service()
      await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
      expect(JSON.parse(store.get("license.state")!).activations[TENANT]).toMatchObject({ activationId: "act-2", shared: true })
      expect(entitled(license)).toBe(true)
      vi.restoreAllMocks()
    })

    it("asks the service to change no sharing when the swap is refused", async () => {
      storeShared(true)
      answer = ({ action }) => (action === "activate" ? denied("not_found") : Response.json({ success: true }))
      await expect(service().replaceKey("TENU-PAID-KEY-0001", [TENANT])).rejects.toThrow()
      expect(calls.every(({ body }) => body.idToken === undefined && body.shareWithTenant !== true)).toBe(true)
    })
  })

  // Task 7: every crash or write failure during a replacement leaves at least one usable key.
  describe("crash safety", () => {
    const savedKey = () => JSON.parse(store.get("license.state")!).key as string
    const releases = (key: string) => calls.filter(({ action, body }) => action === "deactivate" && body.key === key)

    it("keeps the previous key and its activations when the new state cannot be written", async () => {
      storeLicense(trialToken())
      answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ success: true }))
      const license = service()
      license.status([TENANT])
      const set = store.set
      store.set = (key, value) => {
        if (key === "license.state") throw new Error("disk full")
        set(key, value)
      }
      await expect(license.replaceKey("TENU-PAID-KEY-0001", [TENANT])).rejects.toThrow("Your current license is unchanged")
      store.set = set
      // Nothing of the previous key was released; the new key's activation was given back.
      expect(releases("TEST-LICENSE-KEY")).toHaveLength(0)
      expect(releases("TENU-PAID-KEY-0001").map(({ body }) => body.activationId)).toEqual(["act-2"])
      expect(license.status([TENANT]).keyHint).toBe("****-KEY")
      expect(entitled(license)).toBe(true)
      // And after a restart.
      expect(savedKey()).toBe("TEST-LICENSE-KEY")
      expect(entitled(service())).toBe(true)
    })

    it("saves the new key before releasing anything, so a crash during the release keeps it", async () => {
      storeLicense(trialToken())
      const releasing = deferred<Response>()
      answer = ({ action }) => (action === "activate" ? granted("act-2") : releasing.promise)
      const license = service()
      void license.replaceKey("TENU-PAID-KEY-0001", [TENANT]).catch(() => undefined)
      await vi.waitFor(() => expect(releases("TEST-LICENSE-KEY")).toHaveLength(1))
      // The app stops here, while the previous key's release is in flight.
      expect(JSON.parse(store.get("license.state")!)).toMatchObject({
        key: "TENU-PAID-KEY-0001",
        activations: { [TENANT]: { activationId: "act-2" } },
        pendingRelease: [{ key: "TEST-LICENSE-KEY", activationIds: ["act-1"] }],
      })
      calls = []
      answer = () => Response.json({ success: true })
      const restarted = service()
      expect(entitled(restarted)).toBe(true)
      expect(restarted.status([TENANT]).keyHint).toBe("****0001")
      // The next refresh finishes the release.
      answer = ({ action }) => (action === "refresh" ? granted("act-2") : Response.json({ success: true }))
      await restarted.refreshAll()
      expect(releases("TEST-LICENSE-KEY").map(({ body }) => body.activationId)).toEqual(["act-1"])
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toBeUndefined()
      releasing.resolve(Response.json({ success: true }))
    })

    it("retries a release that failed until the service confirms it", async () => {
      storeLicense(trialToken())
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ reason: "upstream" }, { status: 502 }))
      const license = service()
      await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toEqual([{ key: "TEST-LICENSE-KEY", activationIds: ["act-1"] }])
      // A release refused because the activation is gone also counts as done.
      answer = ({ action }) => (action === "refresh" ? granted("act-2") : denied("not_found"))
      await service().refreshAll()
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toBeUndefined()
      vi.restoreAllMocks()
    })

    it("releases a pending previous key before deactivating the machine", async () => {
      store.set("license.state", JSON.stringify({
        key: "TENU-PAID-KEY-0001",
        activations: { [TENANT]: { activationId: "act-2", token: fresh("act-2") } },
        pendingRelease: [{ key: "TEST-LICENSE-KEY", activationIds: ["act-1"] }],
      }))
      answer = () => Response.json({ success: true })
      await service().deactivate()
      expect(calls.map(({ body }) => `${String(body.key)}:${String(body.activationId)}`)).toEqual([
        "TEST-LICENSE-KEY:act-1",
        "TENU-PAID-KEY-0001:act-2",
      ])
    })

    it("keeps a replaced key's release when it cannot be released before deactivating", async () => {
      store.set("license.state", JSON.stringify({
        key: "TENU-PAID-KEY-0001",
        activations: { [TENANT]: { activationId: "act-2", token: fresh("act-2") } },
        pendingRelease: [{ key: "TEST-LICENSE-KEY", activationIds: ["act-1"] }],
      }))
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      answer = ({ body }) => (body.key === "TEST-LICENSE-KEY" ? Response.json({ reason: "upstream" }, { status: 502 }) : Response.json({ success: true }))
      await expect(service().deactivate()).rejects.toThrow("could not be released")
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toEqual([{ key: "TEST-LICENSE-KEY", activationIds: ["act-1"] }])
      vi.restoreAllMocks()
    })

    it("keeps every replaced key's release across a second replacement", async () => {
      storeLicense(trialToken())
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      const unreachable = () => Response.json({ reason: "upstream" }, { status: 502 })
      answer = ({ action }) => (action === "activate" ? granted("act-2") : unreachable())
      const license = service()
      await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
      answer = ({ action }) => (action === "activate" ? granted("act-3") : unreachable())
      await license.replaceKey("TENU-PAID-KEY-0002", [TENANT])
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toEqual([
        { key: "TEST-LICENSE-KEY", activationIds: ["act-1"] },
        { key: "TENU-PAID-KEY-0001", activationIds: ["act-2"] },
      ])
      calls = []
      answer = ({ action }) => (action === "refresh" ? granted("act-3") : Response.json({ success: true }))
      await service().refreshAll()
      expect(calls.filter(({ action }) => action === "deactivate").map(({ body }) => `${String(body.key)}:${String(body.activationId)}`)).toEqual([
        "TEST-LICENSE-KEY:act-1",
        "TENU-PAID-KEY-0001:act-2",
      ])
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toBeUndefined()
      vi.restoreAllMocks()
    })

    it("refreshes first and stops releasing at the first unreachable answer", async () => {
      store.set("license.state", JSON.stringify({
        key: "TENU-PAID-KEY-0001",
        activations: { [TENANT]: { activationId: "act-2", token: fresh("act-2") } },
        pendingRelease: [{ key: "TEST-LICENSE-KEY", activationIds: ["act-a", "act-b", "act-c"] }],
      }))
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      answer = ({ action }) => (action === "refresh" ? granted("act-2") : Response.json({ reason: "upstream" }, { status: 502 }))
      await service().refreshAll()
      expect(calls.map(({ action }) => action)).toEqual(["refresh", "deactivate"])
      expect(JSON.parse(store.get("license.state")!).pendingRelease).toEqual([{ key: "TEST-LICENSE-KEY", activationIds: ["act-a", "act-b", "act-c"] }])
      vi.restoreAllMocks()
    })

    it("gives the new key's activations back even when a change listener throws", async () => {
      storeLicense(trialToken())
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ success: true }))
      const license = service({ onChange: () => { throw new Error("listener failed") } })
      license.status([TENANT])
      const set = store.set
      store.set = (key, value) => {
        if (key === "license.state") throw new Error("disk full")
        set(key, value)
      }
      await expect(license.replaceKey("TENU-PAID-KEY-0001", [TENANT])).rejects.toThrow("Your current license is unchanged")
      store.set = set
      expect(releases("TENU-PAID-KEY-0001").map(({ body }) => body.activationId)).toEqual(["act-2"])
      vi.restoreAllMocks()
    })

    it("does not undo a saved replacement when a change listener throws", async () => {
      storeLicense(trialToken())
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      answer = ({ action }) => (action === "activate" ? granted("act-2") : Response.json({ success: true }))
      const license = service({ onChange: () => { throw new Error("listener failed") } })
      await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
      expect(JSON.parse(store.get("license.state")!)).toMatchObject({ key: "TENU-PAID-KEY-0001", activations: { [TENANT]: { activationId: "act-2" } } })
      expect(calls.filter(({ action, body }) => action === "deactivate" && body.key === "TENU-PAID-KEY-0001")).toHaveLength(0)
      vi.restoreAllMocks()
    })

    it("ignores a damaged release record", () => {
      store.set("license.state", JSON.stringify({
        key: "TENU-PAID-KEY-0001",
        activations: { [TENANT]: { activationId: "act-2", token: fresh("act-2") } },
        pendingRelease: [{ key: 7, activationIds: "act-1" }, null],
      }))
      const license = service()
      expect(entitled(license)).toBe(true)
    })
  })

  it("needs a signed-in tenant and a well-formed key", async () => {
    storeLicense(trialToken())
    const license = service()
    await expect(license.replaceKey("short", [TENANT])).rejects.toThrow("Enter a valid license key.")
    expect(calls).toHaveLength(0)
    // A saved key with no activation on this machine needs a signed-in tenant to switch.
    store.set("license.state", JSON.stringify({ key: "TEST-LICENSE-KEY", activations: {} }))
    await expect(service().replaceKey("TENU-PAID-KEY-0001", [])).rejects.toThrow("Sign in to a tenant")
    expect(calls).toHaveLength(0)
  })

  it("keeps another license's expiry as validUntil next to a trial", () => {
    const orgExpiry = Math.floor(Date.now() / 1000) + 10 * 86400
    store.set("license.state", JSON.stringify({
      key: "TEST-LICENSE-KEY",
      activations: {
        [TENANT]: { activationId: "act-1", token: trialToken() },
        [TENANT_B]: { activationId: "act-2", source: "tenant", token: fresh("act-2", { v: 2, tenantId: TENANT_B, keyExp: orgExpiry }) },
      },
    }))
    const status = service().status([TENANT, TENANT_B])
    expect(status.trial).toBe(true)
    expect(status.validUntil).toBe(new Date(orgExpiry * 1000).toISOString())
    expect(Date.parse(status.trialEndsAt!)).toBeGreaterThan(Date.parse(status.validUntil!))
    expect(licenseExpiryWarning(status)).toBe("expiring")
  })
})

// Task 14: a signing key rotation needs a window in which tokens of both keys verify.
describe("LicenseService key ring", () => {
  const next = generateKeyPairSync("ed25519")
  const nextPem = next.publicKey.export({ type: "spki", format: "pem" }).toString()

  it("accepts tokens of the current and the rotation key during the overlap", async () => {
    storeLicense(fresh("act-1"))
    const license = service({ publicKey: [publicPem, nextPem] })
    expect(entitled(license)).toBe(true)
    // The service switched to the next key: its tokens are accepted as well.
    answer = () => Response.json({ token: token({ act: "act-1", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 14 * 86400 }, next.privateKey), activationId: "act-1", plan: "pro" })
    await license.refreshAll()
    expect(calls.map(({ action }) => action)).toEqual(["refresh"])
    expect(entitled(license)).toBe(true)
    expect(entitled(service({ publicKey: [nextPem] }))).toBe(true)
  })

  it("rejects tokens of a key outside the ring", () => {
    storeLicense(token({ act: "act-1" }, next.privateKey))
    expect(entitled(service({ publicKey: [publicPem] }))).toBe(false)
  })

  it("needs at least one key", () => {
    expect(() => service({ publicKey: [] })).toThrow("verification key is required")
  })
})

// Task 15: a wrong signer and a wrong clock used to share one message; only the clock is fixed here.
describe("LicenseService verification diagnostics", () => {
  // The service's own clock, which issues every token below.
  const SERVER_NOW = T0
  const issuedNow = (act: string, key = privateKey) =>
    token({ act, iat: Math.floor(SERVER_NOW / 1000), exp: Math.floor(SERVER_NOW / 1000) + 14 * 86400 }, key)

  afterEach(() => vi.useRealTimers())

  it("names a token signed by another key as a signer problem", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(SERVER_NOW)
    const other = generateKeyPairSync("ed25519").privateKey
    answer = () => Response.json({ token: issuedNow("act-1", other), activationId: "act-1", plan: "pro" })
    const license = service()
    await expect(license.setKey("TENU-PRO-KEY-0001", [TENANT])).rejects.toThrow(TOKEN_SIGNATURE_PROBLEM)
  })

  it.each([
    ["ahead", 15 * DAY, "This computer's clock is ahead: it shows 2026-09-16 12:00 UTC, but the license was issued on 2026-09-01 12:00 UTC."],
  ])("names a clock %s of the licensing service", async (_, offset, text) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(SERVER_NOW + offset)
    answer = () => Response.json({ token: issuedNow("act-1"), activationId: "act-1", plan: "pro" })
    const license = service()
    const error = await license.setKey("TENU-PRO-KEY-0001", [TENANT]).then(() => null, (caught: unknown) => caught as Error)
    expect(error?.message).toContain(text)
    expect(error?.message).not.toContain("signed")
  })

  it("names a token issued for another tenant", async () => {
    answer = () => granted("act-1", {}, { tenantId: TENANT_B })
    await expect(service().setKey("TENU-PRO-KEY-0001", [TENANT])).rejects.toThrow("answered for a different tenant or installation")
  })

  it("names a cached token from another signer on the License page, but not a merely expired one", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(SERVER_NOW)
    storeLicense(issuedNow("act-1", generateKeyPairSync("ed25519").privateKey))
    expect(service().status([TENANT]).keyMessage).toBe(TOKEN_SIGNATURE_PROBLEM)
    // Two weeks offline: the token expired normally, which is no clock problem.
    storeLicense(issuedNow("act-1"))
    vi.setSystemTime(SERVER_NOW + 15 * DAY)
    expect(service().status([TENANT]).keyMessage).toContain("could not be verified. Retry")
  })
})

// Task 9: a throttled batch (one NAT, many admins or tenants) completes without entering the key again.
describe("LicenseService throttled requests", () => {
  const throttled = (seconds: string | null) =>
    new Response(JSON.stringify({ reason: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json", ...(seconds === null ? {} : { "retry-after": seconds }) },
    })

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("waits as long as the service asks and activates every tenant with one key entry", async () => {
    let limited = 1
    answer = ({ body }) => {
      if (body.tenantId === TENANT_B && limited > 0) {
        limited--
        return throttled("3")
      }
      return granted(body.tenantId === TENANT_B ? "act-b" : "act-a", {}, { tenantId: body.tenantId })
    }
    const license = service()
    const done = license.setKey("TENU-MSP-KEY-0001", [TENANT, TENANT_B])
    await vi.advanceTimersByTimeAsync(2_900)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(200)
    await done
    expect(calls.map(({ body }) => body.tenantId)).toEqual([TENANT, TENANT_B, TENANT_B])
    expect(entitled(license, TENANT)).toBe(true)
    expect(entitled(license, TENANT_B)).toBe(true)
  })

  it("stops after a bounded number of retries and keeps a cached activation", async () => {
    storeLicense(fresh("act-1"))
    answer = () => throttled("1")
    const license = service()
    const refreshed = license.refreshAll()
    await vi.advanceTimersByTimeAsync(10_000)
    await refreshed
    expect(calls).toHaveLength(3)
    expect(entitled(license)).toBe(true)
    expect(license.status([TENANT]).tenants[0]!.entitled).toBe(true)
  })

  it.each([
    [String(THROTTLE_MAX_WAIT_MS / 1000 + 100), "Try again in 2 minutes."],
    [null, "Try again in a minute."],
  ])("does not wait for Retry-After %s and says when to retry", async (seconds, text) => {
    answer = () => throttled(seconds)
    const license = service()
    await expect(license.setKey("TENU-PRO-KEY-0001", [TENANT])).rejects.toThrow(text)
    expect(calls).toHaveLength(1)
  })
})

describe("LicenseService after a trial", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(T0)
  })
  afterEach(() => vi.useRealTimers())

  const trialEnd = Math.floor(T0 / 1000) + 20 * 86400
  const trialClaims = { v: 2, keyExp: trialEnd, trial: true, sub: "trial-key-id" }
  const payloadOf = (value: string | null) => (value ? JSON.parse(Buffer.from(value.split(".")[0]!, "base64url").toString()) : null)

  it("keeps the trial token once the key expired and says when the trial ended", async () => {
    answer = () => granted("act-1", {}, trialClaims)
    const license = service()
    await license.setKey("TENU-TRIAL-0001", [TENANT])
    expect(license.status([TENANT])).toMatchObject({ trial: true, trialEndedAt: null })
    expect(payloadOf(license.trialCheckoutToken())).toMatchObject({ sub: "trial-key-id", trial: true })

    // The trial key expired: the service refuses it, the activation is dropped and the tenant
    // continues on Community.
    vi.setSystemTime(trialEnd * 1000 + DAY)
    answer = () => denied("expired")
    await expect(license.requireEntitlement(TENANT, { retry: true })).resolves.toBe("community")
    expect(JSON.parse(store.get("license.state")!).activations).toEqual({})
    const status = license.status([TENANT])
    expect(status).toMatchObject({ trial: false, trialEndsAt: null, trialEndedAt: new Date(trialEnd * 1000).toISOString(), hasKey: true })
    // Still there for Buy Pro, also after a restart.
    expect(payloadOf(service().trialCheckoutToken())).toMatchObject({ sub: "trial-key-id" })
    expect(service().status([TENANT]).trialEndedAt).toBe(new Date(trialEnd * 1000).toISOString())
  })

  it("drops the trial token once a key that is not a trial key is active", async () => {
    answer = () => granted("act-1", {}, trialClaims)
    const license = service()
    await license.setKey("TENU-TRIAL-0001", [TENANT])
    answer = ({ action }) => (action === "activate" ? granted("act-2", {}, { sub: "paid-key-id" }) : Response.json({ success: true }))
    await license.replaceKey("TENU-PAID-KEY-0001", [TENANT])
    expect(license.trialCheckoutToken()).toBeNull()
    expect(license.status([TENANT])).toMatchObject({ trial: false, trialEndedAt: null })
    expect(JSON.parse(store.get("license.state")!).trialToken).toBeUndefined()
  })

  it("has no trial token for a paid key, and none without a key", async () => {
    answer = () => granted("act-1", {}, { v: 2, keyExp: trialEnd })
    const license = service()
    expect(license.trialCheckoutToken()).toBeNull()
    await license.setKey("TENU-PAID-KEY-0001", [TENANT])
    expect(license.trialCheckoutToken()).toBeNull()
    expect(license.status([TENANT]).trialEndedAt).toBeNull()
  })

  it("does not call the trial ended while an organization license covers a tenant", () => {
    store.set("license.state", JSON.stringify({
      key: "TENU-TRIAL-0001",
      trialToken: token({ ...trialClaims, keyExp: Math.floor(T0 / 1000) - DAY / 1000 }),
      activations: { [TENANT]: { activationId: "act-org", token: token({ act: "act-org" }), source: "tenant", displayKey: "****ORG1" } },
    }))
    const license = service()
    expect(license.status([TENANT]).trialEndedAt).toBeNull()
    expect(license.status([TENANT_B]).trialEndedAt).toBeNull()
    store.set("license.state", JSON.stringify({ key: "TENU-TRIAL-0001", trialToken: token({ ...trialClaims, keyExp: Math.floor(T0 / 1000) - DAY / 1000 }), activations: {} }))
    expect(service().status([TENANT]).trialEndedAt).toBe(new Date(T0 - DAY).toISOString())
  })

  it("finds the trial token of an activation stored before it was kept separately", () => {
    storeLicense(token({ ...trialClaims, keyExp: Math.floor(T0 / 1000) + DAY / 1000 }))
    expect(payloadOf(service().trialCheckoutToken())).toMatchObject({ sub: "trial-key-id" })
  })

  it("knows the saved key, so a copied copy of it is not offered again", async () => {
    answer = () => granted("act-1", {}, trialClaims)
    const license = service()
    expect(license.isSavedKey("TENU-TRIAL-0001")).toBe(false)
    await license.setKey("TENU-TRIAL-0001", [TENANT])
    expect(license.isSavedKey(" TENU-TRIAL-0001 ")).toBe(true)
    expect(license.isSavedKey("TENU-PAID-KEY-0001")).toBe(false)
  })
})

describe("Community choice after coverage ends", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0) })
  afterEach(() => vi.useRealTimers())

  it.each([true, false])("keeps background callers from choosing after a trial=%s key ends", async (trial) => {
    const end = Math.floor(T0 / 1000) + 86400
    store.set("license.state", JSON.stringify({ key: "TEST-LICENSE-KEY", activations: {
      [TENANT]: { activationId: "act-1", token: token({ v: 2, ...(trial ? { trial: true } : {}), keyExp: end, exp: trial ? end : end + 86400 }) },
      [TENANT_B]: { activationId: "act-2", token: token({ tenantId: TENANT_B, act: "act-2", v: 2, ...(trial ? { trial: true } : {}), keyExp: end, exp: trial ? end : end + 86400 }) },
    } }))
    const license = service({ connectedTenantIds: () => [TENANT, TENANT_B] })
    const backup = vi.fn()
    const run = vi.fn(async (id: string) => { await license.requireEntitlement(id); backup(id); return { status: "Completed" as const, message: "Done" } })
    const scheduler = new BackupScheduler(store, run, undefined, undefined, (id) => ({ plan: license.plan(id), azure: false, endedAt: license.coverageEndedAt(id), pendingChoice: license.communityPendingTenants().includes(id) }))
    for (const tenantId of [TENANT, TENANT_B]) scheduler.set({ tenantId, enabled: true, frequency: "daily", time: "02:00" })
    expect(license.communityChoices()).toEqual([])
    expect(license.coverageEndedAt(TENANT)).toBe(end * 1000)
    vi.setSystemTime(T0 + 2 * 86400_000 + 1)
    expect(license.status([TENANT, TENANT_B]).communityChoiceTenantIds).toEqual(trial ? [TENANT, TENANT_B] : [])
    answer = () => denied("expired")
    await Promise.all([TENANT, TENANT_B].map(async (id) => {
      await expect(license.requireEntitlement(id)).rejects.toThrow(/choose which tenant/)
    }))
    expect(store.get("license.communityTenant")).toBeNull()
    await scheduler.tick()
    expect(run).not.toHaveBeenCalled()
    expect(license.plan(TENANT)).toBeNull()
    expect(() => license.chooseCommunity("unknown")).toThrow("Choose a connected tenant")
    license.chooseCommunity(TENANT_B)
    expect(license.plan(TENANT_B)).toBe("community")
    await scheduler.tick()
    expect(run).toHaveBeenCalledWith(TENANT_B, false, expect.any(String))
    expect(backup).toHaveBeenCalledExactlyOnceWith(TENANT_B)
    expect(scheduler.list().find((schedule) => schedule.tenantId === TENANT_B)?.lastStatus).toBe("Completed")
    expect(scheduler.list().find((schedule) => schedule.tenantId === TENANT_B)).toMatchObject({ frequency: "daily", attempts: 0 })
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow("Backups of this tenant are kept")
    expect(service({ connectedTenantIds: () => [TENANT, TENANT_B] }).plan(TENANT_B)).toBe("community")
    expect(license.coverageEndedAt(TENANT)).toBe(end * 1000)
  })

  it("keeps the single tenant automatic path and excludes covered tenants", async () => {
    const license = service({ connectedTenantIds: () => [TENANT] })
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
    expect(license.communityChoices()).toEqual([])
    expect(license.coverageEndedAt(TENANT)).toBeUndefined()
  })
})

it("explains that a locked tenant keeps its backups even without a server message", () => {
  store.set(`license.coverageEnd.${TENANT}`, String(T0 - DAY))
  const license = service()
  expect(renderLicensePage(license.status([TENANT]))).toContain("Backups of this tenant are kept. Add a license to use it again.")
})

describe("Community eligibility verification", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0) })
  afterEach(() => vi.useRealTimers())

  function expiredVerification(keyExpired = false) {
    const now = Math.floor(T0 / 1000)
    store.set("license.state", JSON.stringify({ key: "TEST-LICENSE-KEY", activations: {
      [TENANT]: { activationId: "act-1", token: token({ v: 2, keyExp: now + (keyExpired ? 1 : 30) * 86400, exp: now + 86400 }) },
      [TENANT_B]: { activationId: "act-2", token: token({ tenantId: TENANT_B, act: "act-2", v: 2, keyExp: now + (keyExpired ? 1 : 30) * 86400, exp: now + 86400 }) },
    } }))
    vi.setSystemTime(T0 + 2 * DAY)
  }

  it.each([false, true].flatMap((keyExpired) => ["network", "server"].map((failure) => ({ keyExpired, failure }))))("keeps paid coverage guards for $failure (saved key expired: $keyExpired)", async ({ keyExpired, failure }) => {
    expiredVerification(keyExpired)
    const license = service({ connectedTenantIds: () => [TENANT, TENANT_B] })
    answer = async () => { if (failure === "network") throw new TypeError("fetch failed"); return new Response("Unavailable", { status: 503 }) }
    expect(license.communityChoices()).toEqual([])
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow()
    expect(license.status([TENANT, TENANT_B]).communityChoiceTenantIds).toEqual([])
    expect(() => license.chooseCommunity(TENANT)).toThrow("Choose a connected tenant")
    expect(store.get("license.communityTenant")).toBeNull()
    const prepareCoverage = prepareScheduledCoverage(license)
    const scheduler = new BackupScheduler(store, async () => ({ status: "Failed", message: "Unavailable" }), undefined, undefined, (id) => ({ plan: license.plan(id), azure: true, pendingChoice: license.communityPendingTenants().includes(id) }), () => prepareCoverage(scheduler))
    scheduler.set({ tenantId: TENANT, enabled: true, frequency: "daily", time: "02:00" })
    await scheduler.tick()
    expect(scheduler.list()[0]).toMatchObject({ frequency: "daily" })
    expect(scheduler.list()[0]?.fallbackWeekday).toBeUndefined()
    expect(scheduler.list()[0]?.pausedReason).toBeUndefined()
  })

  it("assesses both tenants before claiming Community and persists confirmed refusals", async () => {
    expiredVerification()
    const connectedTenantIds = () => [TENANT, TENANT_B]
    let license = service({ connectedTenantIds })
    answer = () => denied("revoked")
    await expect(license.requireEntitlement(TENANT)).rejects.toThrow("choose which tenant")
    expect(store.get("license.communityTenant")).toBeNull()
    expect(license.communityChoices()).toEqual([TENANT])
    expect(license.communityPendingTenants()).toEqual([TENANT, TENANT_B])
    license = service({ connectedTenantIds })
    await expect(license.requireEntitlement(TENANT_B)).rejects.toThrow("choose which tenant")
    expect(license.communityChoices()).toEqual([TENANT, TENANT_B])
    expect(store.get("license.communityTenant")).toBeNull()
    const confirmedMarkers = store.get("license.communityEligibility")!
    answer = (call) => granted(`renewed-${call.body.tenantId}`, {}, { tenantId: call.body.tenantId, v: 2, keyExp: Math.floor(Date.now() / 1000) + 30 * 86400, exp: Math.floor(Date.now() / 1000) + 86400 })
    await license.retry([TENANT, TENANT_B])
    expect(license.plan(TENANT)).toBe("pro")
    expect(license.plan(TENANT_B)).toBe("pro")
    vi.setSystemTime(T0 + 4 * DAY)
    expect(license.communityChoices()).toEqual([])
    store.set("license.communityEligibility", confirmedMarkers)
    expect(service({ connectedTenantIds }).communityChoices()).toEqual([])
  })

  it("offers a confirmed lapse while another check is unavailable, then honors later paid coverage", async () => {
    expiredVerification()
    const license = service({ connectedTenantIds: () => [TENANT, TENANT_B] })
    answer = (call) => { if (call.body.tenantId === TENANT_B) throw new TypeError("fetch failed"); return denied("revoked") }
    await license.retry([TENANT, TENANT_B])
    expect(license.communityPendingTenants()).toEqual([TENANT, TENANT_B])
    expect(license.communityChoices()).toEqual([TENANT])
    license.chooseCommunity(TENANT)
    expect(license.plan(TENANT)).toBe("community")
    expect(license.communityPendingTenants()).toEqual([])
    answer = (call) => granted(`renewed-${call.body.tenantId}`, {}, { tenantId: call.body.tenantId, v: 2, keyExp: Math.floor(Date.now() / 1000) + 30 * 86400, exp: Math.floor(Date.now() / 1000) + 86400 })
    await expect(license.requireEntitlement(TENANT_B, { retry: true })).resolves.toBe("pro")
    expect(store.get("license.communityTenant")).toBe(TENANT)
  })

  it("does not reuse a confirmed refusal after the saved key changes", async () => {
    expiredVerification()
    const connectedTenantIds = () => [TENANT, TENANT_B]
    const license = service({ connectedTenantIds })
    answer = () => denied("revoked")
    await license.retry([TENANT, TENANT_B])
    expect(license.communityChoices()).toEqual([TENANT, TENANT_B])
    const state = JSON.parse(store.get("license.state")!)
    store.set("license.state", JSON.stringify({ ...state, key: "OTHER-LICENSE-KEY" }))
    expect(service({ connectedTenantIds }).communityChoices()).toEqual([])
  })

  it.each(["invalid", "[]", '{"bad":"none"}', `{"${TENANT}":42}`, `{"${TENANT}":"invalid"}`])("ignores malformed eligibility markers: %s", (markers) => {
    expiredVerification()
    store.set("license.communityEligibility", markers)
    expect(service({ connectedTenantIds: () => [TENANT, TENANT_B] }).communityChoices()).toEqual([])
  })

  it("does not flush an unchanged coverage date from status reads", () => {
    storeLicense(token({ v: 2, keyExp: Math.floor(T0 / 1000) + 86400 }))
    const license = service()
    const writes = vi.spyOn(store, "set")
    license.status([TENANT])
    license.coverageEndedAt(TENANT)
    license.status([TENANT])
    expect(writes.mock.calls.filter(([key]) => key.startsWith("license.coverageEnd."))).toHaveLength(1)
  })

  it("keeps coverage dates in memory if persistence fails and a refresh removes the token", async () => {
    const end = Math.floor(T0 / 1000) + 86400
    storeLicense(token({ v: 2, keyExp: end }))
    const license = service()
    const set = store.set
    vi.spyOn(store, "set").mockImplementation((key, value) => {
      if (key.startsWith("license.coverageEnd.")) throw new Error("Write unavailable")
      set(key, value)
    })
    expect(() => license.status([TENANT])).not.toThrow()
    answer = () => denied("revoked")
    await license.refreshAll()
    expect(license.coverageEndedAt(TENANT)).toBe(end * 1000)
    const get = store.get
    vi.spyOn(store, "get").mockImplementation((key) => {
      if (key.startsWith("license.coverageEnd.")) throw new Error("Read unavailable")
      return get(key)
    })
    expect(license.coverageEndedAt(TENANT)).toBe(end * 1000)
  })

  it("ignores a non-finite saved coverage date", () => {
    store.set(`license.coverageEnd.${TENANT}`, "Infinity")
    expect(service().coverageEndedAt(TENANT)).toBeUndefined()
  })
})


it("keeps first-use claiming for imported tenants with no coverage history", async () => {
  const license = service({ connectedTenantIds: () => [TENANT, TENANT_B] })
  expect(license.communityPendingTenants()).toEqual([])
  await expect(license.requireEntitlement(TENANT_B)).resolves.toBe("community")
  expect(store.get("license.communityTenant")).toBe(TENANT_B)
})

it("checks pending tenants before slots without background claiming and updates after removal", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    vi.setSystemTime(T0)
    let connected = [TENANT, TENANT_B]
    store.set(`license.coverageEnd.${TENANT}`, String(T0 - DAY))
    const license = service({ connectedTenantIds: () => connected })
    const run = vi.fn(async (id: string) => { await license.requireEntitlement(id); return { status: "Completed" as const, message: "Done" } })
    const prepareCoverage = prepareScheduledCoverage(license)
    const scheduler = new BackupScheduler(store, run, undefined, undefined, (id) => ({ plan: license.plan(id), azure: false, pendingChoice: license.communityPendingTenants().includes(id) }), () => prepareCoverage(scheduler))
    for (const tenantId of connected) scheduler.set({ tenantId, enabled: true, frequency: "weekly", weekday: new Date(T0).getDay(), time: "00:00" })
    vi.setSystemTime(T0 + 7 * DAY)
    await scheduler.tick()
    expect(run).not.toHaveBeenCalled()
    expect(store.get("license.communityTenant")).toBeNull()
    expect(scheduler.list().every((schedule) => schedule.attempts === 0 && !schedule.lastStatus)).toBe(true)
    connected = [TENANT]
    scheduler.remove(TENANT_B)
    expect(license.status(connected).communityChoicePendingTenantIds).toEqual([])
    await scheduler.tick()
    expect(run).toHaveBeenCalledExactlyOnceWith(TENANT, false, expect.any(String))
  } finally { vi.useRealTimers() }
})


it("discovers renewed organization coverage before the next weekly slot through scheduler preparation", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    vi.setSystemTime(T0)
    answer = () => denied("tenant_not_licensed")
    const license = service({ connectedTenantIds: () => [TENANT] })
    await license.requireEntitlement(TENANT)
    const run = vi.fn(async () => ({ status: "Completed" as const, message: "Done" }))
    const prepareCoverage = prepareScheduledCoverage(license)
    const scheduler = new BackupScheduler(store, run, undefined, undefined, (id) => ({ plan: license.plan(id), azure: false }), () => prepareCoverage(scheduler))
    scheduler.set({ tenantId: TENANT, enabled: true, frequency: "daily", time: "02:00" })
    expect(scheduler.list()[0]?.fallbackWeekday).not.toBeUndefined()
    const checks = calls.length
    await scheduler.tick()
    expect(calls).toHaveLength(checks)
    vi.setSystemTime(T0 + 6 * 60 * 60_000 + 1)
    answer = () => granted("renewed-org", { source: "tenant" })
    await scheduler.tick()
    expect(license.plan(TENANT)).toBe("pro")
    expect(scheduler.list()[0]?.fallbackWeekday).toBeUndefined()
    vi.setSystemTime(T0 + DAY)
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})


it("does not claim Community for restored profiles before a schedule is due", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    vi.setSystemTime(T0)
    const license = service({ connectedTenantIds: () => [TENANT, TENANT_B] })
    const scheduler = new BackupScheduler(store, async () => ({ status: "Completed", message: "Done" }))
    const slot = new Date(T0 + 60_000)
    const time = `${String(slot.getHours()).padStart(2, "0")}:${String(slot.getMinutes()).padStart(2, "0")}`
    for (const tenantId of [TENANT, TENANT_B]) scheduler.set({ tenantId, enabled: true, frequency: "daily", time })
    const prepare = prepareScheduledCoverage(license)
    await prepare(scheduler)
    expect(calls).toHaveLength(0)
    expect(store.get("license.communityTenant")).toBeNull()
    vi.setSystemTime(T0 + 60_000)
    await prepare(scheduler)
    expect(store.get("license.communityTenant")).toBe(TENANT)
  } finally { vi.useRealTimers() }
})

describe("emailed trial keys refused for a tenant", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0) })
  afterEach(() => vi.useRealTimers())

  it.each([false, true])("keeps the key and the tenant's previous state (Community %s)", async community => {
    if (community) store.set("license.communityTenant", TENANT)
    answer = () => denied("trial_used")
    const license = service()
    await expect(license.setKey("TEST-TRIAL-KEY", [TENANT])).rejects.toMatchObject({ reason: "trial_used" })
    expect(JSON.parse(store.get("license.state")!).key).toBe("TEST-TRIAL-KEY")
    expect(JSON.parse(store.get("license.state")!)).not.toHaveProperty("keyFailure")
    expect(license.status([TENANT])).toMatchObject({ hasKey: true, keyState: "pending", keyMessage: null, communityTenantId: community ? TENANT : null })
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ entitled: false, plan: community ? "community" : null, coverageEnded: false, message: "This tenant already had a Pro trial. Buy Pro to continue, or write to support@tenuvault.com for a quote or an invoice." })
    for (let attempt = 0; attempt < 3; attempt++) {
      if (community) await expect(license.requireEntitlement(TENANT)).resolves.toBe("community")
      else await expect(license.requireEntitlement(TENANT)).rejects.toMatchObject({ reason: "trial_used" })
    }
    expect(calls).toHaveLength(1)
    expect(store.get(`license.coverageEnd.${TENANT}`)).toBeNull()
    expect(store.get("license.communityEligibility")).toBeNull()
    expect(license.communityChoices()).toEqual([])
  })

  it("can activate the same key for another tenant after a refused activation", async () => {
    answer = ({ action, body }) => action === "tenant" ? denied("tenant_not_licensed") : body.tenantId === TENANT ? denied("trial_used") : granted("act-b", {}, { tenantId: TENANT_B, tenants: 2 })
    const license = service()
    await license.setKey("TEST-TRIAL-KEY", [])
    await expect(license.requireEntitlement(TENANT)).rejects.toMatchObject({ reason: "trial_used" })
    expect(license.status([TENANT]).keyState).toBe("pending")
    await expect(license.requireEntitlement(TENANT_B)).resolves.toBe("pro")
    expect(license.status([TENANT, TENANT_B])).toMatchObject({ keyState: "active", keyMessage: null, communityTenantId: null })
    expect(JSON.parse(store.get("license.state")!)).not.toHaveProperty("keyFailure")
    expect(entitled(license, TENANT_B)).toBe(true)
    await expect(license.requireEntitlement(TENANT)).rejects.toMatchObject({ reason: "trial_used" })
    expect(calls.filter(call => call.action === "activate" && call.body.tenantId === TENANT)).toHaveLength(1)
  })

  it.each([undefined, "tenant"])("preserves another tenant's %s activation", async source => {
    const entry = { activationId: "act-b", token: fresh("act-b", { tenantId: TENANT_B }), ...(source ? { source } : {}) }
    store.set("license.state", JSON.stringify({ key: "TEST-TRIAL-KEY", activations: { [TENANT_B]: entry } }))
    answer = () => denied("trial_used")
    const license = service()
    await expect(license.setKey("TEST-TRIAL-KEY", [TENANT, TENANT_B])).rejects.toMatchObject({ reason: "trial_used" })
    expect(JSON.parse(store.get("license.state")!).activations[TENANT_B]).toEqual(entry)
    expect(entitled(license, TENANT_B)).toBe(true)
    expect(license.status([TENANT]).tenants[0]?.coverageEnded).toBe(false)
    expect(store.get(`license.coverageEnd.${TENANT}`)).toBeNull()
  })

  it("retries only on request, after the normal cooldown, or with a new key", async () => {
    answer = ({ action }) => denied(action === "activate" ? "trial_used" : "tenant_not_licensed")
    const license = service()
    await expect(license.setKey("TEST-TRIAL-KEY", [TENANT])).rejects.toMatchObject({ reason: "trial_used" })
    await license.retry([TENANT])
    expect(calls.filter(call => call.action === "activate")).toHaveLength(2)
    await expect(license.requireEntitlement(TENANT)).rejects.toMatchObject({ reason: "trial_used" })
    expect(calls.filter(call => call.action === "activate")).toHaveLength(2)
    vi.setSystemTime(T0 + FAILURE_COOLDOWN_MS + 1)
    await expect(license.requireEntitlement(TENANT)).rejects.toMatchObject({ reason: "trial_used" })
    expect(calls.filter(call => call.action === "activate")).toHaveLength(3)
    await license.setKey("NEW-TRIAL-KEY", [])
    answer = () => granted("new-act")
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    expect(calls.filter(call => call.action === "activate")).toHaveLength(4)
  })

  it("keeps valid cached coverage if a refresh returns trial_used", async () => {
    storeLicense(token())
    const license = service()
    const activation = JSON.parse(store.get("license.state")!).activations[TENANT]
    answer = () => denied("trial_used")
    await license.refreshAll()
    expect(entitled(license)).toBe(true)
    expect(JSON.parse(store.get("license.state")!).activations[TENANT]).toEqual(activation)
    expect(JSON.parse(store.get("license.state")!)).not.toHaveProperty("keyFailure")
    expect(store.get("license.communityEligibility")).toBeNull()
  })
})

describe("trial key refusal cooldown with existing coverage", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0) })
  afterEach(() => vi.useRealTimers())

  it("does not repeatedly try a refused key while refreshing an active tenant trial", async () => {
    const claims = { v: 2, trial: true, keyExp: Math.floor(T0 / 1000) + 14 * 86400 }
    store.set("license.state", JSON.stringify({ key: "TEST-TRIAL-KEY", activations: { [TENANT]: { activationId: "act-1", token: token(claims), source: "trial" } } }))
    answer = ({ action, body }) => action === "activate" ? denied("trial_used") : body.action === "activate" ? denied("tenant_not_licensed") : granted("act-1", { source: "trial", trial: true, keyExp: claims.keyExp }, claims)
    const license = service()
    await license.refreshAll()
    await license.refreshAll()
    expect(calls.filter(call => call.action === "activate")).toHaveLength(1)
    expect(license.status([TENANT]).tenants[0]).toMatchObject({ source: "trial", entitled: true })
    expect(JSON.parse(store.get("license.state")!)).not.toHaveProperty("keyFailure")
  })

  it("clears tenant-specific refusals when replacing the saved key", async () => {
    store.set("license.state", JSON.stringify({ key: "TEST-TRIAL-KEY", activations: { [TENANT_B]: { activationId: "act-b", token: fresh("act-b", { tenantId: TENANT_B, tenants: 2 }) } } }))
    const license = service()
    answer = () => denied("trial_used")
    await expect(license.setKey("TEST-TRIAL-KEY", [TENANT])).rejects.toMatchObject({ reason: "trial_used" })
    answer = ({ action, body }) => action === "deactivate" ? Response.json({ success: true }) : granted("new-act", {}, { tenantId: body.tenantId, tenants: 2 })
    await license.replaceKey("NEW-TRIAL-KEY", [TENANT_B])
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    expect(calls.filter(call => call.action === "activate" && call.body.tenantId === TENANT)).toHaveLength(2)
  })
})

it("does not apply a refused candidate key's cooldown to the saved key after rollback", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0)
  try {
    const license = service()
    await license.setKey("PREVIOUS-TRIAL-KEY", [])
    answer = ({ body }) => body.tenantId === TENANT ? denied("trial_used") : Response.json({ error: "Unavailable" }, { status: 500 })
    await expect(license.setKey("CANDIDATE-TRIAL-KEY", [TENANT, TENANT_B])).rejects.toMatchObject({ reason: "trial_used" })
    expect(JSON.parse(store.get("license.state")!).key).toBe("PREVIOUS-TRIAL-KEY")
    answer = () => granted("act-previous")
    await expect(license.requireEntitlement(TENANT)).resolves.toBe("pro")
    expect(calls.at(-1)?.body.key).toBe("PREVIOUS-TRIAL-KEY")
  } finally { vi.useRealTimers() }
})

describe("Desktop build sign-in availability", () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([false, true])("gates the TenuVault app by server health on stable and lab builds (lab build: %s)", async lab => {
    vi.stubGlobal("__TV_LAB_BUILD__", lab)
    let enabled = false
    const fetch = vi.fn(async () => Response.json({ connectMethods: { tenuvaultApp: enabled } }))
    const licensing = service({ fetch, clientId: () => TENUVAULT_CLIENT_ID })
    const gate = new ConnectionCapabilities(
      () => ({ version: 1, method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID, origin: "wizard", createdAt: "", updatedAt: "" }),
      () => [],
      fresh => licensing.connectMethodEnabled("tenuvaultApp", fresh),
      () => licensing.connectMethodEnabledNow("tenuvaultApp"),
    )
    expect(await licensing.tenuvaultAppEnabled(true)).toBe(false)
    expect(licensing.connectMethodEnabledNow("tenuvaultApp")).toBe(false)
    await expect(gate.requireConnectionEnabled(TENANT, TENUVAULT_CLIENT_ID)).rejects.toThrow("temporarily unavailable")
    enabled = true
    expect(await licensing.tenuvaultAppEnabled(true)).toBe(true)
    expect(licensing.connectMethodEnabledNow("tenuvaultApp")).toBe(true)
    await expect(gate.requireConnectionEnabled(TENANT, TENUVAULT_CLIENT_ID)).resolves.toBeUndefined()
    const url = new URL("https://graph.microsoft.com/beta/me")
    gate.requireIssuedToken(TENANT, TENUVAULT_CLIENT_ID, "https://graph.microsoft.com/.default", "fixture-token")
    const request = await gate.authorizeRequest(url, url, { headers: { Authorization: "Bearer fixture-token" } }, TENANT)
    expect(request?.beforeDispatch).toBeTypeOf("function")
    expect(() => request?.beforeDispatch?.()).not.toThrow()
    enabled = false
    await expect(gate.authorizeRequest(url, url, { headers: { Authorization: "Bearer fixture-token" } }, TENANT))
      .rejects.toThrow("temporarily unavailable")
    expect(() => request?.beforeDispatch?.()).toThrow("temporarily unavailable")
  })
})

describe("tenant hashes on the license wire", () => {
  const digest = createHash("sha256").update(TENANT, "utf8").digest("hex")

  it.each([
    { enabled: true, proof: "fresh.signed.token", hashed: true },
    { enabled: true, proof: null, hashed: false },
    { enabled: false, proof: "fresh.signed.token", hashed: false },
    { enabled: "true", proof: "fresh.signed.token", hashed: false },
    { enabled: undefined, proof: "fresh.signed.token", hashed: false },
  ])("negotiates key activation and refresh with health $enabled and proof $proof", async ({ enabled, proof, hashed }) => {
    answer = ({ action }) => action === "health"
      ? Response.json({ organizationLicenses: { clientIdSets: true, tenantIdHashes: enabled } })
      : granted("act-1", { shared: true })
    const licensing = service({ ownClientId: () => APP_ID, idTokenValue: proof })
    await licensing.setKey("TEST-LICENSE-KEY", [TENANT])
    await licensing.refreshAll()
    for (const action of ["activate", "refresh"]) {
      const body = calls.find(call => call.action === action)?.body
      expect(body).toBeDefined()
      if (hashed) {
        expect(body).toMatchObject({ tenantIdHash: digest, idToken: proof })
        expect(body).not.toHaveProperty("tenantId")
      } else {
        expect(body).toMatchObject({ tenantId: TENANT })
        expect(body).not.toHaveProperty("tenantIdHash")
      }
    }
  })

  it("loads organization health before sending the TenuVault app's first tenant proof", async () => {
    answer = ({ action }) => action === "health"
      ? Response.json({ organizationLicenses: { clientIdSets: true, tenantIdHashes: true } })
      : granted("act-1")
    const licensing = service({ clientId: () => TENUVAULT_CLIENT_ID, idTokenValue: "fresh.signed.token" })
    await expect(licensing.requireEntitlement(TENANT)).resolves.toBe("pro")
    expect(calls.find(call => call.action === "tenant")?.body).toMatchObject({
      tenantIdHash: digest, idToken: "fresh.signed.token", action: "activate",
    })
  })

  it("refreshes expired organization health before sending a tenant refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(T0)
    try {
      let tenantIdHashes = false
      answer = ({ action }) => action === "health"
        ? Response.json({ organizationLicenses: { clientIdSets: true, tenantIdHashes } })
        : granted("act-1")
      const licensing = service({ clientId: () => APP_ID, idTokenValue: "fresh.signed.token" })
      await expect(licensing.requireEntitlement(TENANT)).resolves.toBe("pro")
      expect(calls.find(call => call.action === "tenant")?.body).not.toHaveProperty("tenantIdHash")
      tenantIdHashes = true
      vi.setSystemTime(T0 + 121_000)
      await licensing.refreshAll()
      expect(calls.filter(call => call.action === "health")).toHaveLength(2)
      expect(calls.filter(call => call.action === "tenant").at(-1)?.body).toMatchObject({
        tenantIdHash: digest, idToken: "fresh.signed.token", action: "refresh",
      })
    } finally { vi.useRealTimers() }
  })
})

it("requests a separate Community assessment grant with signed-in proof and accepts 60 seconds of clock skew", async () => {
  const proof = "x." + Buffer.from(JSON.stringify({ tid: TENANT })).toString("base64url") + ".y"
  const license = service({ idTokenValue: proof })
  vi.spyOn(license, "requireEntitlement").mockResolvedValue("community")
  license.status([TENANT])
  const iat = Math.floor(Date.now() / 1000) + 60
  const body = "cis1." + Buffer.from(JSON.stringify({ v: 1, aud: "cis-assessment", tenantId: TENANT, installId: INSTALL, level: 1, iat, exp: iat + 120 })).toString("base64url")
  const grant = body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url")
  answer = ({ action }) => Response.json(action === "health" ? { cisCommunityAssessment: true } : { grant })
  await expect(license.communityCisGrant(TENANT, () => true)).resolves.toMatchObject({ token: grant })
  expect(calls.at(-1)).toMatchObject({ action: "assessment-grant", body: { idToken: proof, installId: INSTALL, level: 1 } })
  await expect(license.communityCisGrant(TENANT_B, () => true)).resolves.toBeNull()
  expect(calls.map(c => c.action)).toEqual(["health", "assessment-grant"])
})

it("never submits Community proof unless health explicitly offers the grant", async () => {
  const proof = "x." + Buffer.from(JSON.stringify({ tid: TENANT })).toString("base64url") + ".y"
  const license = service({ idTokenValue: proof })
  vi.spyOn(license, "requireEntitlement").mockResolvedValue("community")
  license.status([TENANT])
  answer = () => Response.json({})
  await expect(license.communityCisGrant(TENANT, () => true)).resolves.toBeNull()
  expect(calls.map(c => c.action)).toEqual(["health"])
})
