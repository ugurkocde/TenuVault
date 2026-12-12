import { extendReadOnlyFixture } from "./batch-read-only.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/frameworks/nist-csf", ({ apiRoutes, ipcHandlers }, post) => {
    const tenantId = "demo-tenant-a"
    const frameworkId = "nist-csf"
    const scope = { platforms: ["windows"], essentialEightMaturityLevel: 1, defStanRiskLevel: 1 }
    /** @param {string} runId @param {string} generatedAt @param {boolean} current */
    function run(runId, generatedAt, current) {
      return {
        schemaVersion: 1, runId, tenantId, frameworkId, sourceCommit: "demo-source",
        snapshotSha256: "demo-snapshot", rulesetSha256: "demo-rules", licenseNotice: "Simulated comparison.",
        assessment: {
          generatedAt, scope, disclaimer: "Simulation of selected configuration evidence.",
          provenance: { rulesetVersion: "demo-v1", deviceState: "notCollected", effectiveAccess: "unverified" },
          collectionCoverage: [{ family: "settingsCatalog", status: "incomplete", errors: ["Firewall extension evidence was unavailable."],
            collectedPolicies: 1, recognizedPolicies: 1, unsupportedPolicies: 0 }],
          frameworks: [{
            framework: { id: frameworkId, name: "NIST CSF 2.0", version: "2.0" },
            controls: [{ control: { id: "PR.PS-01", title: "Configuration management", summary: "Review configuration evidence." },
              status: "notAssessed", capabilityIds: [], enforcedCapabilityIds: [], excludedCapabilityIds: [], unassessedAspects: [],
              unavailableCheck: { assessmentStatus: "unableToCheck", result: null, settingId: "demo-management-evidence",
                expectedValue: "Reviewed", actualValue: null, reason: "Organizational evidence was unavailable." } }],
            summary: { totalControls: 1, notAssessed: 1, applicableControls: 1 },
          }],
          capabilities: [
            { capability: { id: "demo-firewall", name: "Firewall configuration" }, status: current ? "enforced" : "disabledByPolicy",
              evidence: [], limitations: [], reason: "Settings Catalog evidence.",
              checks: [{ settingId: "device_demo_firewall", expectedValue: "On", actualValue: current ? "On" : "Off",
                assessmentStatus: "checked", result: current ? "matches" : "different", policyName: "Workstation firewall",
                policyId: "demo-firewall", assignment: { state: "assigned", targets: ["Demo Workstations"], exclusions: [], filters: [] } }] },
            { capability: { id: "demo-firewall-extension", name: "Firewall extension coverage" }, status: "collectionIncomplete",
              evidence: [], limitations: ["The policy family was only partially read."], checks: [{ settingId: "device_demo_firewall_extension", expectedValue: "On", actualValue: null,
                assessmentStatus: "unableToCheck", result: null, reason: "This policy type could not be read." }] },
          ],
        },
      }
    }
    const current = run("demo-native-current", "2026-12-09T10:00:00.000Z", true)
    const previous = run("demo-native-previous", "2026-12-08T10:00:00.000Z", false)
    const job = { jobId: "demo-native-job", tenantId, frameworkId, startedAt: current.assessment.generatedAt }
    let started = false
    const baseStatus = ipcHandlers["license:status"]
    ipcHandlers["license:status"] = async () => {
      const status = /** @type {{tenants: object[]}} */ (await baseStatus())
      return { ...status, hasKey: false, plan: "community", tenantLimit: 1, communityTenantId: tenantId,
        tenants: status.tenants.map(row => ({ ...row, plan: "community", entitled: false })) }
    }
    apiRoutes["/api/frameworks"] = request => {
      const body = post(request)
      if (body.action === "assess-jobs") return { jobs: [] }
      if (body.action === "native-jobs") return { jobs: started ? [{ ...job, status: "completed", runId: current.runId }] : [] }
      if (body.frameworkId !== frameworkId) throw new Error("Unknown native fixture framework.")
      if (body.action === "native-info") return { rights: { edition: "2.0", sourceContentLicense: "Public domain", contentMode: "Independent mapping", strategies: [] } }
      if (body.tenantId !== tenantId) throw new Error("Unknown native fixture tenant.")
      if (body.action === "native-history") return { history: started ? [current, previous] : [previous], persistent: true }
      if (body.action === "native-start") {
        started = true
        return { job: { ...job, status: "running", step: "collecting", progress: 30 } }
      }
      throw new Error("Unexpected native assessment fixture action.")
    }
  }, { demoIdentity: true })
}
