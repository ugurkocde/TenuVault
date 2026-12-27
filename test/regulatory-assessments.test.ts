import { afterEach, expect, it, vi } from "vitest"
import { handleNativeFramework, setNativeFrameworkAuthorization, setNativeFrameworkStore } from "../src/main/frameworks/native"
import { handleFramework } from "../src/main/frameworks/service"
import { collectNativeEvidence } from "../src/main/frameworks/collector"
import { REGULATORY_CAPABILITIES } from "../src/shared/compliance/capabilities"
import { createEvidenceManifest, DORA, NIS2 } from "../src/shared/compliance"
import { capabilityComparison, frameworkSourceCommit } from "../src/shared/compliance/native"
import { frameworkFeature } from "../src/shared/frameworks/catalog"
import { PlanRequired, type Plan } from "../src/shared/plans"
import rights from "../src/shared/compliance/rights.json"

const tenantId = "11111111-1111-1111-1111-111111111111"
const appId = "22222222-2222-2222-2222-222222222222"
const assignment = { target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }
const actions = [{ scheduledActionConfigurations: [{ actionType: "block", gracePeriodHours: 0 }] }]
const empty = () => collectNativeEvidence({ list: async () => [], get: async () => ({}) }, true)
afterEach(() => vi.unstubAllGlobals())

it.each([
  [NIS2, 6, 60, 163, ["21.2.a", "21.2.c", "21.2.d", "21.2.f"]],
  [DORA, 15, 62, 169, []],
] as const)("pins supporting controls, capabilities and signals for $0.id", async (framework, controls, capabilities, signals, outside) => {
  const data = await empty()
  await expect(createEvidenceManifest(data, {}, framework.id)).rejects.toBeInstanceOf(PlanRequired)
  const { assessment } = await createEvidenceManifest(data, {}, framework.id, "pro")
  expect(assessment.frameworks).toHaveLength(1)
  expect(assessment.frameworks[0]!.controls).toHaveLength(controls)
  expect(assessment.capabilities).toHaveLength(capabilities)
  expect(assessment.capabilities.flatMap(c => c.capability.signals)).toHaveLength(signals)
  expect(Object.keys(framework.controls).filter(id => !Object.values(framework.mappings).flat().includes(id))).toEqual(outside)
  expect(Object.keys(framework.mappings).sort()).toEqual(REGULATORY_CAPABILITIES.map(c => c.id).sort())
  for (const id of Object.values(framework.mappings).flat()) expect(framework.controls[id]?.evidenceStrength).toBe("supporting")
  expect(rights.providers.find(row => row.id === framework.id)?.mappingSourceCommit).toBe(frameworkSourceCommit(framework.id))
  expect(assessment.capabilities.filter(c => c.capability.id.includes("inactivity-lock"))).toHaveLength(framework === DORA ? 4 : 0)
})

it.each([NIS2.id, DORA.id])("checks %s on direct calls and after loss of a paid entitlement", async frameworkId => {
  const stored = new Map<string, string>()
  setNativeFrameworkStore({ get: key => stored.get(key) ?? null, set: (key, value) => { stored.set(key, value) }, delete: key => { stored.delete(key) } })
  const fetch = vi.fn(async (url: unknown) => String(url).includes("login.microsoftonline.com") ? Response.json({ access_token: "mock" }) : Response.json({ value: [] }))
  vi.stubGlobal("fetch", fetch)
  const request = (action: string, runId?: string) => handleNativeFramework({ tenantId, appId, frameworkId, action, ...(runId && { runId }), plan: "msp" })
  expect(frameworkFeature(frameworkId)).toBe("regulatoryAssessments")
  for (const plan of ["community", undefined] as const) {
    setNativeFrameworkAuthorization(async () => plan)
    for (const action of ["native-start", "native-assess", "native-pdf", "native-csv", "native-json"]) await expect(request(action)).rejects.toMatchObject({ status: 402 })
  }
  await expect(handleFramework({ action: "workspace-save", frameworkId, tenantId })).rejects.toMatchObject({ status: 403 })
  expect(fetch).not.toHaveBeenCalled()
  let checks = 0
  setNativeFrameworkAuthorization(async () => ++checks < 3 ? "pro" : "community")
  await expect(request("native-assess")).rejects.toMatchObject({ status: 402 })
  expect(stored.size).toBe(0)
  let plan: Plan = "pro"
  setNativeFrameworkAuthorization(async () => plan)
  const { run } = await (await request("native-assess")).json()
  expect(run.sourceCommit).toBe(frameworkSourceCommit(frameworkId))
  plan = "msp"
  const calls = fetch.mock.calls.length
  for (const action of ["native-json", "native-csv", "native-pdf"]) expect((await request(action, run.runId)).ok).toBe(true)
  for (const action of ["native-json", "native-csv", "native-pdf"]) {
    let verified = false
    setNativeFrameworkAuthorization(async () => {
      if (verified) return "community"
      verified = true
      return "pro"
    })
    await expect(request(action, run.runId)).rejects.toMatchObject({ status: 402 })
  }
  plan = "community"
  setNativeFrameworkAuthorization(async () => plan)
  expect((await (await request("native-history")).json()).currentRunIds).toEqual([run.runId])
  await expect(request("native-json", run.runId)).rejects.toMatchObject({ status: 402 })
  expect(fetch.mock.calls.length).toBe(calls)
})

it.each([
  ["windows", "windows10CompliancePolicy", "passwordMinutesOfInactivityBeforeLock"],
  ["macos", "macOSCompliancePolicy", "passwordMinutesOfInactivityBeforeLock"],
  ["ios", "iosCompliancePolicy", "passcodeMinutesOfInactivityBeforeScreenTimeout"],
  ["android", "androidWorkProfileCompliancePolicy", "passwordMinutesOfInactivityBeforeLock"],
])("checks assigned %s inactivity limits with block actions and rejects incomplete evidence", async (platform, type, field) => {
  const data = await collectNativeEvidence({
    list: async path => path === "deviceManagement/deviceCompliancePolicies?$select=id" ? [{ id: "p" }] : path.endsWith("/assignments") ? [assignment] : [],
    get: async () => ({ id: "p", "@odata.type": "#microsoft.graph." + type, [field]: 15, scheduledActionsForRule: actions }),
  }, true)
  const check = async () => (await createEvidenceManifest(data, {}, DORA.id, "msp")).assessment.capabilities.find(c => c.capability.id === platform + "-inactivity-lock")!
  expect(capabilityComparison(await check())).toBe("matches")
  const policy = data.compliancePolicies[0]
  data.compliancePolicies.push({ ...policy, id: "other", [field]: 0 })
  expect(capabilityComparison(await check())).toBe("different")
  data.compliancePolicies.pop()
  policy[field] = "****"
  expect(capabilityComparison(await check())).toBe("unableToCheck")
  policy[field] = 15
  policy.assignments = []
  expect(capabilityComparison(await check())).toBe("missing")
  policy.assignments = [assignment]
  policy.collectionStatus.assignments = "incomplete"
  expect(capabilityComparison(await check())).toBe("unableToCheck")
  policy.collectionStatus.assignments = "complete"
  delete policy.scheduledActionsForRule
  expect(capabilityComparison(await check())).toBe("unableToCheck")
})

it("requires the Windows DeviceLock parent and handles the independent seconds limit", async () => {
  const data = await empty()
  const parent = "device_vendor_msft_policy_config_devicelock_devicepasswordenabled"
  const timeout = { settingDefinitionId: "device_vendor_msft_policy_config_devicelock_maxinactivitytimedevicelock", simpleSettingValue: { value: 5 } }
  const settings = [{ settingInstance: timeout }]
  data.settingsCatalog.push({ id: "p", settings, assignments: [assignment] })
  const check = async () => capabilityComparison((await createEvidenceManifest(data, {}, DORA.id, "pro")).assessment.capabilities.find(c => c.capability.id === "windows-inactivity-lock")!)
  expect(await check()).toBe("unableToCheck")
  data.settingsCatalog[0].settings = [{ settingInstance: { settingDefinitionId: parent, choiceSettingValue: { value: parent + "_0", children: [timeout] } } }]
  expect(await check()).toBe("matches")
  data.settingsCatalog[0].settings = settings
  timeout.settingDefinitionId = "device_vendor_msft_policy_config_localpoliciessecurityoptions_interactivelogon_machineinactivitylimit_v2"
  timeout.simpleSettingValue.value = 300
  expect(await check()).toBe("matches")
  timeout.simpleSettingValue.value = 1.5
  expect(await check()).toBe("unableToCheck")
})

it("keeps skipped Conditional Access unknown without fabricating authentication method evidence", async () => {
  const data = await collectNativeEvidence({ list: async () => [], get: async () => ({}) }, false)
  for (const framework of [NIS2, DORA]) {
    const { assessment } = await createEvidenceManifest(data, {}, framework.id, "pro")
    const tenant = assessment.capabilities.filter(c => c.capability.platform === "tenant")
    expect(tenant.length).toBeGreaterThan(0)
    for (const result of tenant) {
      expect(result.capability.id).not.toMatch(/method|security-defaults/)
      expect(capabilityComparison(result)).toBe("unableToCheck")
    }
    expect(assessment.frameworks[0]!.framework.note).toContain("security defaults are unassessed")
  }
})
