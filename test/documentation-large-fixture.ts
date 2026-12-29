import type { GraphCall } from "../src/portal/lib/policies/graph-restore"

export const policyCount = 2624
const root = "deviceManagement/configurationPolicies"
const group = "00000000-0000-0000-0000-000000000123"
const options = [
  "allowarchivescanning", "allowbehaviormonitoring", "allowcloudprotection", "allowemailscanning",
  "allowfullscanonmappednetworkdrives", "allowfullscanremovabledrivescanning", "allowioavprotection",
  "allowonaccessprotection", "allowrealtimemonitoring", "allowscanningnetworkfiles", "allowscriptscanning",
  "allowuseruiaccess", "attacksurfacereductionrules_blockadobereaderfromcreatingchildprocesses",
  "attacksurfacereductionrules_blockallofficeapplicationsfromcreatingchildprocesses",
  "attacksurfacereductionrules_blockexecutablecontentfromemailclientandwebmail",
  "attacksurfacereductionrules_blockexecutionofpotentiallyobfuscatedscripts",
  "attacksurfacereductionrules_blockofficeapplicationsfromcreatingexecutablecontent",
  "attacksurfacereductionrules_blockofficeapplicationsfrominjectingcodeintootherprocesses",
  "attacksurfacereductionrules_blockpersistencethroughwmieventsubscription", "attacksurfacereductionrules_blockprocesscreationsfrompsexecandwmicommands",
]
export const suffix = (n: number) => String(n).padStart(4, "0")
export const policyId = (n: number) => "10000000-0000-4000-8000-00000000" + suffix(n)
export const policyName = (n: number) => "Windows endpoint protection " + suffix(n)

export const largeIntune: GraphCall = async (method, path): ReturnType<GraphCall> => {
  if (method !== "GET") throw Error("Unexpected write")
  const [resource, query] = path.split("?")
  if (resource === root) {
    const start = Number(new URLSearchParams(query).get("$skip")) || 0
    const end = Math.min(start + 100, policyCount)
    const value = Array.from({ length: end - start }, (_, i) => ({
      id: policyId(start + i), name: policyName(start + i), platforms: "windows10", technologies: "mdm",
      settingCount: options.length + 1,
    }))
    return { status: 200, body: { value, ...(end < policyCount && { "@odata.nextLink": `https://graph.microsoft.com/beta/${root}?$skip=${end}` }) } }
  }
  if (resource?.startsWith(root + "/")) {
    if (resource.endsWith("/assignments")) return { status: 200, body: { value: [
      { target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } },
      { target: { "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: group } },
    ] } }
    const last = resource.includes(policyId(policyCount - 1))
    const value = options.map(option => {
      const settingDefinitionId = "device_vendor_msft_policy_config_defender_" + option
      const choice = option.startsWith("allow") ? last ? "0" : "1" : "block"
      return { settingInstance: { settingDefinitionId, choiceSettingValue: { value: settingDefinitionId + "_" + choice, children: [] } } }
    })
    return { status: 200, body: { value: [...value, { settingInstance: {
      settingDefinitionId: "example_presharedkey", simpleSettingValue: { value: "PRIVATE_CANARY" },
    } }] } }
  }
  if (resource === "groups/" + group) return { status: 200, body: { id: group, displayName: "Pilot devices" } }
  return { status: 200, body: { value: [] } }
}
