import { extendReadOnlyFixture } from "./batch-read-only.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/frameworks/ncsc-dsg", ({ apiRoutes }, post) => {
    const reference = "Simulated NCSC Windows 2025 sample"
    const settingId = "device_demo_firewall"
    const policies = [{ name: "Sample workstation firewall", description: "Simulated policy mapping.", platforms: "windows10", technologies: "mdm",
      settings: [{ settingInstance: { settingDefinitionId: settingId, simpleSettingValue: { value: "On" } } }] }]
    const assessment = {
      runId: "demo-pack-run", tenantId: "demo-tenant-a", frameworkId: "ncsc-dsg", reference,
      assessedAt: "2026-12-09T10:00:00.000Z", policyCount: 2,
      findings: [{ key: "demo-pack-finding", policyIndex: 0, settingIndex: 0, policyName: policies[0].name, settingId,
        status: "Different", recommended: "On", observed: [{ policyId: "demo-firewall", policyName: "Workstation firewall", value: "Off" }] }],
    }
    let loaded = false
    let compared = false
    apiRoutes["/api/frameworks"] = request => {
      const body = post(request)
      if (body.action === "native-jobs" || body.action === "assess-jobs") return { jobs: [] }
      if (body.action === "load-ncsc") return { policies, reference }
      if (body.tenantId !== assessment.tenantId || body.frameworkId !== assessment.frameworkId) throw new Error("Unknown policy pack fixture target.")
      const workspace = () => ({
        policies: loaded ? policies : [], reference: loaded ? reference : "", history: compared ? [{ assessment, policies }] : [],
      })
      if (body.action === "workspace-load") return workspace()
      if (body.action === "workspace-save" && Array.isArray(body.policies)) {
        if (body.reference === reference && body.policies.length === policies.length) loaded = true
        else if (body.reference !== "" || body.policies.length !== 0 || loaded) throw new Error("Unexpected policy pack fixture draft.")
        return workspace()
      }
      if (body.action === "assess" && body.reference === reference) { compared = true; return assessment }
      throw new Error("Unexpected policy pack fixture action.")
    }
  }, { demoIdentity: true })
}
