import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */
/** @import { FixtureRequest } from "../electron-host.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ apiRoutes, readBody, accounts: [account] }) {
  const tenantId = account.tenantId
  const createdAt = "2026-11-20T09:00:00.000Z"
  const updatedAt = "2026-12-01T10:00:00.000Z"
  const shared = { tenantId, status: "active", installId: null, baselineReference: "Demo Windows baseline", createdAt, updatedAt }
  const customizations = [
    {
      ...shared, id: "demo-kiosk-timeout", title: "Kiosk lock timeout", summary: "Time-limited exemption for shared stations.",
      policyName: "Windows kiosk profile", settingKey: "demo_kiosk_idle_timeout",
      value: "30 minutes", reason: "Shared stations must stay open for shift handovers.",
      owner: "Demo Workplace Team", expiresAt: "2027-01-15T00:00:00.000Z", version: 2,
      history: [
        { at: createdAt, actor: "Demo Admin", reason: "Documented shared station exemption." },
        { at: updatedAt, actor: "Demo Reviewer", reason: "Transferred ownership to the workplace team." },
      ],
    },
    {
      ...shared, id: "demo-pilot-sync", title: "Pilot sync interval", summary: "Temporary exception for the pilot.",
      policyName: "Demo pilot profile", settingKey: "demo_sync_interval",
      value: "4 hours", reason: "The pilot used a longer interval during the staged rollout.",
      owner: "Demo Deployment Team", expiresAt: "2026-12-05T00:00:00.000Z", version: 1,
      history: [{ at: createdAt, actor: "Demo Admin", reason: "Recorded the pilot decision." }],
    },
  ]

  /** @param {FixtureRequest} request */
  function read(request) {
    const body = readBody(request)
    if (body.tenantId !== tenantId) throw new Error("Unknown demo deviations tenant.")
    return body.action
  }

  apiRoutes["/api/standards"] = request => {
    const action = read(request)
    if (action === "list-customizations") return { customizations }
    if (action === "list-adoptions") return { adoptions: [] }
    throw new Error("The deviations demo only reads saved records.")
  }
  apiRoutes["/api/hygiene"] = request => {
    if (read(request) !== "list") throw new Error("The deviations demo only lists hygiene reviews.")
    return {
      rules: [], scans: [{ collectedAt: "2026-12-08T09:00:00.000Z" }], total: 1,
      findings: [{
        id: "demo-shared-kiosk-finding", title: "Duplicate shared kiosk profile",
        status: "acknowledged", collectedAt: "2026-12-08T09:00:00.000Z",
        review: { action: "acknowledge", by: "Demo Admin", at: updatedAt, note: "The fallback profile stays until the kiosk rollout is complete." },
        settings: [], policies: [{ name: "Windows kiosk fallback" }],
      }],
    }
  }
}

export function loadAcceptedDeviationsFixture() {
  return loadBatch4Fixture("/portal/governance/customizations", customize)
}
