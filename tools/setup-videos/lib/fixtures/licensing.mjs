import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/**
 * The License page from Community through a no-card tenant trial to an active
 * Pro key that is shared with the tenant's other admins. Nothing reaches the
 * licensing service or checkout: every answer comes from this state.
 * @param {FixtureHandlers} handlers
 */
function customizeLicensing({ ipcHandlers }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const licenseKey = "TVPRO-CONTOSO-7Q4M-2KXD"
  /** @type {"community" | "trial" | "pro"} */
  let stage = "community"
  let shared = false
  const empty = {
    tenantId, signedIn: true, activated: false, entitled: false, source: null, plan: "community", tenants: null,
    expiresAt: null, validUntil: null, trial: false, shared: null, shareNeedsSignIn: false, displayKey: null, message: null,
  }
  const status = () => {
    const base = {
      tenantTrialsEnabled: true, tenantTrialPolicy: { days: 30, extensionDays: 14 }, persisted: true, offline: false, message: null,
      keyMessage: null, communityTenantId: tenantId, communityChoiceTenantIds: [], communityChoicePendingTenantIds: [],
    }
    if (stage === "community") {
      return { ...base, hasKey: false, keyState: "none", keyHint: null, plan: null, tenantLimit: null, validUntil: null, tenants: [empty] }
    }
    if (stage === "trial") {
      const trialEndsAt = "2027-01-08T10:00:00.000Z"
      // With tenant trials reported off, the running trial card leaves out its purchase help, which names the support address.
      return {
        ...base, tenantTrialsEnabled: false, hasKey: false, keyState: "none", keyHint: null, plan: null, tenantLimit: null, validUntil: null,
        tenants: [{ ...empty, activated: true, entitled: true, source: "trial", plan: "pro", tenants: 1, trial: true,
          trialEndsAt, validUntil: trialEndsAt, expiresAt: "2026-12-23T10:00:00.000Z", canEnd: true, trialAcknowledged: true }],
      }
    }
    const validUntil = "2027-12-09T10:00:00.000Z"
    return {
      ...base, communityTenantId: null, hasKey: true, keyState: "active", keyHint: "****2KXD", plan: "pro", tenantLimit: 2, validUntil,
      tenants: [{ ...empty, activated: true, entitled: true, source: "key", plan: "pro", tenants: 2, validUntil,
        expiresAt: "2026-12-23T10:00:00.000Z", shared, licenseGroup: "contoso-pro" }],
    }
  }
  /** @param {unknown} id */
  const ownTenant = id => {
    if (id !== tenantId) throw new Error("Unexpected license tenant.")
  }
  ipcHandlers["license:status"] = status
  ipcHandlers["license:refresh"] = status
  ipcHandlers["license:trialUsage"] = id => {
    ownTenant(id)
    return null
  }
  ipcHandlers["license:trialWorkflowsConfigured"] = id => {
    ownTenant(id)
    return false
  }
  ipcHandlers["license:startTenantTrial"] = id => {
    ownTenant(id)
    if (stage !== "community") throw new Error("The trial already started.")
    stage = "trial"
    return status()
  }
  ipcHandlers["license:setKey"] = key => {
    if (key !== licenseKey || stage !== "trial") throw new Error("Unexpected license key.")
    stage = "pro"
    return status()
  }
  ipcHandlers["license:setShared"] = (id, value) => {
    ownTenant(id)
    if (stage !== "pro" || value !== true) throw new Error("Only sharing the active key is available.")
    shared = true
    return status()
  }
}

export function loadLicensingFixture() {
  return extendReadOnlyFixture("/license", customizeLicensing)
}
