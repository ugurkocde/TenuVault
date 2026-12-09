import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @param {import("../electron-host.mjs").FixtureHandlers} handlers */
function customize({ apiRoutes }) {
  const timestamp = "2026-12-09T08:30:00.000Z"
  const counts = {
    ConfigurationPolicies: 18,
    DeviceConfigurations: 8,
    CompliancePolicies: 6,
    AppProtectionWindows: 3,
    ConditionalAccessPolicies: 9,
  }
  const included = Object.keys(counts)
  const id = "demo-first-backup"
  apiRoutes["/api/list-backups"] = () => ({ backups: [{
    id, name: id, timestamp, type: "manual", status: "Completed", coverage: "complete",
    size: 247_000, duration: 12, totalPolicies: 44, counts, readableTypes: included,
    scope: { included, excluded: [], description: "Selected backup types" },
    policies: { configurationPolicies: 18, deviceConfigurations: 8, compliancePolicies: 6, appProtectionPolicies: 3, conditionalAccess: 9 },
  }] })
  /** @param {import("../electron-host.mjs").FixtureRequest} request */
  function readBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a dashboard read.")
    return JSON.parse(new TextDecoder().decode(request.body))
  }

  apiRoutes["/api/drift-scan"] = request => {
    const { action } = readBody(request)
    if (action === "jobs") return { jobs: [] }
    if (action === "result") return { result: null }
    throw new Error("Only dashboard drift reads are available.")
  }
  apiRoutes["/api/audit/logs"] = () => ({ data: [] })
  apiRoutes["/api/scores"] = request => {
    const { action, tenantId } = readBody(request)
    if (action !== "summary") throw new Error("Only the saved score summary is available.")
    const frameworkName = "NIST CSF 2.0"
    return {
      tenantId, tenantName: "Demo tenant", scoringChanged: false,
      frameworks: [{
        frameworkId: "nist-csf-2.0", frameworkName, state: "scored",
        latest: {
          identity: { frameworkName },
          freshness: { assessedAt: "2026-12-09T09:00:00.000Z", stale: false },
          score: { score: 75, coverage: 80, counts: { matching: 12, different: 3, missing: 1, unknown: 4, outsideScope: 0 } },
          incompleteCollection: [],
        },
      }],
    }
  }
}

export function loadTenantDashboardFixture() {
  return extendReadOnlyFixture("/portal/dashboard", customize)
}
