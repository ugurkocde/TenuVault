import { describe, expect, it } from "vitest"
import { policySettingIndex, validatePolicy } from "../src/shared/oib/compare"
import type { Item } from "../src/shared/intune/registry"
import { prepareUpgrade, resetSetting } from "../src/main/oib/upgrade"
import { settingValueHash, type Customization } from "../src/main/oib/acceptance"

const folder = "ConfigurationPolicies"
const flat = "CompliancePolicies"
const template = "GroupPolicyConfigurations"
const catalog = (values: Record<string, number>): Item => ({
  platforms: "windows10", technologies: "mdm", settings: Object.entries(values).map(([settingDefinitionId, value]) => ({
    settingInstance: { settingDefinitionId, simpleSettingValue: { value } },
  })),
})
const recordFor = (folder: string, local: Item, settingKey: string): Customization => ({
  id: settingKey, source: "oib", settingKey, title: settingKey, version: 1,
  valueHash: settingValueHash(policySettingIndex(folder, local)?.get(settingKey)?.value),
} as Customization)
const roots = (item: Item) => Object.fromEntries([...policySettingIndex(folder, item)!].map(([key, { value }]) => [key, (value as Item).simpleSettingValue]))

describe("OIB in-place update", () => {
  it("counts only the accepted Defender customization and applies the release's setting changes", () => {
    const hide = "device_vendor_msft_defender_configuration_hideexclusionsfromlocalusers"
    const hash = "device_vendor_msft_defender_configuration_enablefilehashcomputation"
    const support = "device_vendor_msft_defender_configuration_supportloglocation"
    const exploit = "device_vendor_msft_policy_config_windowsdefendersecuritycenter_disallowexploitprotectionoverride"
    const typePrefix = "#microsoft.graph.deviceManagementConfiguration"
    // OIB exports annotate choice values, while expandable Graph settings omit the nested type.
    const choice = (settingDefinitionId: string, exported: boolean): Item => ({
      settingInstance: {
        "@odata.type": `${typePrefix}ChoiceSettingInstance`,
        settingDefinitionId,
        settingInstanceTemplateReference: null,
        auditRuleInformation: null,
        choiceSettingValue: {
          ...(exported ? { "@odata.type": `${typePrefix}ChoiceSettingValue` } : {}),
          settingValueTemplateReference: null,
          value: `${settingDefinitionId}_1`,
          children: [],
        },
      },
    })
    const supportLog = (value: string): Item => ({
      settingInstance: {
        "@odata.type": `${typePrefix}SimpleSettingInstance`,
        settingDefinitionId: support,
        simpleSettingValue: { "@odata.type": `${typePrefix}StringSettingValue`, value },
      },
    })
    const baselineLog = supportLog("%ProgramData%\\Microsoft\\IntuneManagementExtension\\Logs")
    const tenantLog = supportLog("C:\\CustomLogs")
    const base = { settings: [choice(hide, true), choice(hash, true), baselineLog] }
    const local = { settings: [choice(hide, false), choice(hash, false), tenantLog] }
    const upstream = { settings: [choice(hash, true), baselineLog, choice(exploit, true)] }
    const accepted = recordFor(folder, local, support)

    expect(validatePolicy(folder, base, local)).toMatchObject({
      matched: 2, different: 1, missing: 0, extra: 0,
      mismatches: [{ settingDefinitionId: support }],
    })
    const result = prepareUpgrade(folder, base, local, upstream, [accepted])
    expect(result.preview).toMatchObject({ kept: 1, updated: 2, conflicts: [] })
    expect(result.kept).toEqual([accepted])
    expect(validatePolicy(folder, upstream, result.snapshot)).toMatchObject({
      matched: 2, different: 1, missing: 0, extra: 0,
      mismatches: [{ settingDefinitionId: support, tenantValue: "C:\\CustomLogs" }],
    })
    expect(result.snapshot.settings).toContainEqual(choice(exploit, true))
  })

  it("uses the installed catalog release and preserves local settings, with choices for shared changes", () => {
    const base = catalog({ local: 1, upstream: 1, conflict: 1, otherConflict: 1 })
    const local = catalog({ local: 2, upstream: 1, conflict: 2, otherConflict: 2 })
    const upstream = catalog({ local: 1, upstream: 3, conflict: 3, otherConflict: 3 })
    const accepted = recordFor(folder, local, "conflict")
    const result = prepareUpgrade(folder, base, local, upstream, [accepted])
    expect(result.preview).toMatchObject({ baseKnown: true, kept: 2, updated: 2,
      conflicts: [{ key: "conflict", defaultChoice: "local" }, { key: "otherConflict", defaultChoice: "upstream" }] })
    expect(roots(result.snapshot)).toEqual({ local: { value: 2 }, upstream: { value: 3 }, conflict: { value: 2 }, otherConflict: { value: 3 } })
    expect(result.kept).toEqual([accepted])
    const overwritten = prepareUpgrade(folder, base, local, upstream, [accepted], { conflict: "upstream" })
    expect(roots(overwritten.snapshot).conflict).toEqual({ value: 3 })
    expect(overwritten.overwritten).toEqual([accepted])
  })

  it("merges flat values per property and excludes metadata from the choices", () => {
    const base = { displayName: "Baseline - v3.4", custom: 1, release: 1, typeChanged: 1 }
    const local = { ...base, displayName: "Renamed", custom: 2, assignments: [{ id: "local" }] }
    const upstream = { ...base, displayName: "Baseline - v4.0", release: 3, typeChanged: [1] }
    const result = prepareUpgrade(flat, base, local, upstream, [])
    expect(result.preview.conflicts).toMatchObject([{ key: "typeChanged", defaultChoice: "upstream" }])
    expect(result.snapshot).toEqual({ displayName: "Baseline - v4.0", custom: 2, release: 3, typeChanged: [1] })
  })

  it("uses accepted values as defaults when the source release is unknown", () => {
    const local = { accepted: 2, changed: 2 }
    const result = prepareUpgrade(flat, null, local, { accepted: 3, changed: 3 }, [recordFor(flat, local, "accepted"), recordFor(flat, { changed: 9 }, "changed")])
    expect(result.preview).toMatchObject({ baseKnown: false, conflicts: [{ key: "accepted", defaultChoice: "local" }, { key: "changed", defaultChoice: "upstream" }] })
    expect(result.snapshot).toEqual({ accepted: 2, changed: 3 })
  })

  it("lists removed acceptances for retirement and clears flat settings removed from the baseline", () => {
    const local = { removed: 2, stayed: 1 }
    const record = recordFor(flat, local, "removed")
    const result = prepareUpgrade(flat, { removed: 1, stayed: 1 }, local, { stayed: 1 }, [record])
    expect(result.preview.removed).toEqual([{ key: "removed", label: "Removed" }])
    expect(result.snapshot).toEqual({ removed: null, stayed: 1 })
    expect(result.removed).toEqual([record])
    expect(result.kept).toEqual([])
  })

  it("warns before replacing administrative template customizations and marks them for retirement", () => {
    const id = "2157c04e-bd27-4756-a2d9-03d7bb360d72"
    const local = { definitionValues: [{ definition: { id, displayName: "Setting" }, enabled: false }] }
    const record = recordFor(template, local, id)
    const upstream = { definitionValues: [{ definition: { id }, enabled: true }] }
    const result = prepareUpgrade(template, null, local, upstream, [record])
    expect(result.preview.warnings).toContain("Setting will be replaced.")
    expect(result.snapshot).toBe(upstream)
    expect(result.removed).toEqual([])
    expect(result.overwritten).toEqual([record])
  })

  it("resets a selected root directly to the baseline", () => {
    const result = resetSetting(folder, catalog({ target: 7, other: 7 }), catalog({ target: 1, other: 1 }), "target")
    expect(roots(result)).toEqual({ target: { value: 1 }, other: { value: 7 } })
  })
})
