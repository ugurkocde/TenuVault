import { extendReadOnlyFixture } from "./batch-read-only.mjs"
import { installDemoTenants } from "./connected-tenants.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/license", ({ storage, ipcHandlers }) => {
    const tenants = JSON.parse(storage.get("tenuvault_tenants") ?? "[]").slice(0, 2)
    storage.set("tenuvault_tenants", JSON.stringify(tenants))
    const primary = "demo-tenant-a"
    const secondary = "demo-tenant-b"
    const key = "DEMO-XXXX-XXXX-PRO"
    const ends = "2027-01-08T10:00:00.000Z"
    let chosen = false
    /** @type {"community" | "trial" | "pro"} */
    let state = "community"
    const status = () => ({
      tenantTrialsEnabled: false, hasKey: state === "pro", keyState: state === "pro" ? "active" : "none",
      keyHint: state === "pro" ? key : null, persisted: state === "pro", offline: false, message: null,
      plan: state === "pro" ? "pro" : "community", tenantLimit: state === "pro" ? 2 : 1,
      communityTenantId: chosen ? primary : null,
      communityChoicePendingTenantIds: !chosen && state === "community" ? [primary, secondary] : [],
      communityChoiceTenantIds: !chosen && state === "community" ? [primary, secondary] : [],
      tenants: [primary, secondary].map(tenantId => {
        if (state === "pro") return {
          tenantId, signedIn: true, activated: true, entitled: true, plan: "pro", tenants: 2,
          source: tenantId === primary ? "key" : "tenant", trial: false, shared: tenantId === secondary,
          displayKey: tenantId === primary ? key : null, validUntil: ends,
        }
        if (state === "trial" && tenantId === primary) return {
          tenantId, signedIn: true, activated: true, entitled: true, source: "trial", plan: "pro", tenants: 1,
          trial: true, trialEndsAt: ends, validUntil: ends, trialAcknowledged: true,
        }
        return { tenantId, signedIn: tenantId === primary, activated: tenantId === primary, entitled: false, source: null, plan: "community", trial: false,
          ...(tenantId === primary ? { trialCanResume: true, trialResumeUntil: ends } : {}) }
      }),
    })
    ipcHandlers["license:status"] = status
    ipcHandlers["license:refresh"] = status
    ipcHandlers["license:chooseCommunity"] = id => {
      if (id !== primary || chosen || state !== "community") throw new Error("Unexpected Community fixture choice.")
      chosen = true
      return status()
    }
    ipcHandlers["license:tenantTrialAction"] = (id, action) => {
      if (id !== primary || action !== "resume_trial" || !chosen || state !== "community") throw new Error("Unexpected fixture trial request.")
      state = "trial"
      return status()
    }
    ipcHandlers["license:setKey"] = value => {
      if (state !== "trial" || value !== key) throw new Error("Unexpected fixture license key.")
      state = "pro"
      return status()
    }
  }, { demoIdentity: true, prepare: installDemoTenants })
}
