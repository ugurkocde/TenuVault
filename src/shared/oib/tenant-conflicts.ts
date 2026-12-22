import type { SettingNames } from "../intune/drift"
import { definitionLabel } from "../intune/drift-format"
import { optionDisplayName } from "../frameworks/cis-display"
import { typeForFolder, type Item, type Json } from "../intune/registry"
import { adminTemplateIndex, canonical, flatIndex } from "./compare"

export const CONFLICT_RISKS = {
  overlapping: "Both assigned: shared include target",
  unconfirmed: "Both assigned: overlap unconfirmed",
  inactive: "One or neither assigned",
  unknown: "Assignment status unknown",
} as const
export type ConflictRisk = keyof typeof CONFLICT_RISKS

export interface ConflictAssignmentTarget {
  kind: "group" | "exclude" | "all-users" | "all-devices" | "unknown"
  id?: string
  filterId?: string
  filterMode?: string
  inherited: boolean
}
export interface ConflictAssignments {
  state: "assigned" | "unassigned" | "unknown"
  targets: ConflictAssignmentTarget[]
  error?: string
}
export interface ConflictPolicy {
  key: string
  id: string
  folder: string
  name: string
  origin: "oib" | "other"
  identity: string
  assignments: ConflictAssignments
}
export interface TenantSettingConflict {
  oibKey: string
  otherKey: string
  settingId: string
  label: string
  category?: string
  description?: string
  oibValue: string
  otherValue: string
  kind: "conflict" | "duplicate"
  risk: ConflictRisk
  evidence: string[]
}
export interface ConflictCoverage {
  folder: string
  label: string
  status: "read" | "partial" | "unreadable" | "unsupported"
  listed: number
  read: number
  settings: number
  notes: string[]
}
export interface CachedSettingUsage {
  policyKey: string
  id: string
  value: string
}

export interface TenantConflictScan {
  version: 1
  tenantId: string
  scannedAt: string
  startedAt: string
  policies: ConflictPolicy[]
  findings: TenantSettingConflict[]
  settings?: CachedSettingUsage[]
  settingsLimited?: boolean
  coverage: ConflictCoverage[]
  limitations: string[]
  omittedFindings: number
}

export type TenantConflictScanResult = TenantConflictScan & (
  { saved: true } | { saved: false; warning: string }
)

export const CONFLICT_FOLDERS = [
  "ConfigurationPolicies", "DeviceConfigurations", "GroupPolicyConfigurations",
  "FeatureUpdateProfiles", "QualityUpdateProfiles", "QualityUpdatePolicies", "DriverUpdateProfiles",
  "AppProtectionIOS", "AppProtectionAndroid", "AppProtectionWindows",
] as const

export const CONFLICT_LIMITATIONS = [
  "Settings Catalog and modern Endpoint Security policies share a setting identity when their platform sets and native setting IDs match. Legacy Endpoint Security intents are outside scan coverage. Legacy device profiles require the same subtype.",
  "Collections, repeated/grouped rules, reusable references, secrets and opaque payloads are not compared. Coverage lists the policies with omitted settings.",
  "Assignments are evidence of potential overlap, not proof of an effective device conflict. Group membership, filters, exclusions, applicability rules and app targeting are not evaluated.",
  "OIBID markers and local stock deployment/comparison records identify OIB. Recorded custom-baseline writes take precedence. Copies that retain OIB markers and customisations made outside this device cannot always be distinguished.",
  "Values are read from deployed policies, not a published OIB release. Flat profiles can include Graph-returned defaults. Matching values are duplicates, not proof that either policy is redundant.",
  "Displayed values are shortened after 500 characters; equality is checked using the complete comparable value.",
]

const object = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown) => typeof value === "string" ? value : ""
const scalar = (value: unknown): value is string | number | boolean => ["string", "number", "boolean"].includes(typeof value)
const cut = (value: string) => value.length > 500 ? `${value.slice(0, 500)}...` : value
export const conflictPolicyKey = (folder: string, id: string) => `${folder}:${id.toLowerCase()}`

export function isTenantConflictScan(value: unknown): value is TenantConflictScan {
  const strings = (list: unknown) => Array.isArray(list) && list.every(entry => typeof entry === "string")
  const count = (number: unknown) => typeof number === "number" && Number.isSafeInteger(number) && number >= 0
  const assignments = (entry: unknown) => object(entry) && ["assigned", "unassigned", "unknown"].includes(text(entry.state)) &&
    (entry.error === undefined || typeof entry.error === "string") && Array.isArray(entry.targets) && entry.targets.every(target =>
      object(target) && ["group", "exclude", "all-users", "all-devices", "unknown"].includes(text(target.kind)) &&
      typeof target.inherited === "boolean" && ["id", "filterId", "filterMode"].every(key => target[key] === undefined || typeof target[key] === "string"))
  if (!object(value) || value.version !== 1 || typeof value.tenantId !== "string" ||
    !["scannedAt", "startedAt"].every(key => typeof value[key] === "string" && Number.isFinite(Date.parse(String(value[key])))) ||
    !strings(value.limitations) || !count(value.omittedFindings) || !Array.isArray(value.policies) || !Array.isArray(value.findings) || !Array.isArray(value.coverage)) return false
  if (!value.policies.every(policy => object(policy) && ["key", "id", "folder", "name", "identity"].every(key => typeof policy[key] === "string") &&
    ["oib", "other"].includes(text(policy.origin)) && assignments(policy.assignments))) return false
  const keys = new Set(value.policies.map(policy => object(policy) ? policy.key : undefined))
  if (value.settingsLimited !== undefined && typeof value.settingsLimited !== "boolean") return false
  if (value.settings !== undefined && (!Array.isArray(value.settings) || !value.settings.every(setting =>
    object(setting) && keys.has(setting.policyKey) && typeof setting.id === "string" && typeof setting.value === "string"))) return false
  return value.findings.every(finding => object(finding) && keys.has(finding.oibKey) && keys.has(finding.otherKey) &&
    ["oibKey", "otherKey", "settingId", "label", "oibValue", "otherValue"].every(key => typeof finding[key] === "string") &&
    (finding.category === undefined || typeof finding.category === "string") && (finding.description === undefined || typeof finding.description === "string") && ["conflict", "duplicate"].includes(text(finding.kind)) &&
    Object.hasOwn(CONFLICT_RISKS, text(finding.risk)) && strings(finding.evidence)) &&
    value.coverage.every(entry => object(entry) && typeof entry.folder === "string" && typeof entry.label === "string" &&
      ["read", "partial", "unreadable", "unsupported"].includes(text(entry.status)) && count(entry.listed) && count(entry.read) && count(entry.settings) && strings(entry.notes))
}

export function conflictAssignments(assignments: Item[] | undefined, error?: string): ConflictAssignments {
  if (!assignments) return { state: "unknown", targets: [], error: error ?? "Assignments were not returned." }
  const targets = assignments.map((assignment): ConflictAssignmentTarget => {
    const target = object(assignment) && object(assignment.target) ? assignment.target : {}
    const type = text(target["@odata.type"]).replace(/^#?microsoft\.graph\./, "")
    const id = text(target.groupId).toLowerCase()
    const kind = type === "exclusionGroupAssignmentTarget" && id ? "exclude"
      : type === "groupAssignmentTarget" && id ? "group"
        : ["allUsersAssignmentTarget", "allLicensedUsersAssignmentTarget"].includes(type) ? "all-users"
          : type === "allDevicesAssignmentTarget" ? "all-devices" : "unknown"
    const filterId = text(target.deviceAndAppManagementAssignmentFilterId)
    const filterMode = text(target.deviceAndAppManagementAssignmentFilterType)
    return {
      kind, ...(id ? { id } : {}),
      ...(filterId && filterId !== "00000000-0000-0000-0000-000000000000" && filterMode !== "none" ? { filterId, filterMode: filterMode || "unknown" } : {}),
      inherited: object(assignment) && text(assignment.source).toLowerCase() === "policysets",
    }
  })
  return { state: targets.some(target => target.kind === "unknown") ? "unknown" : targets.some(target => target.kind !== "exclude") ? "assigned" : "unassigned", targets }
}

export function assignmentRisk(a: ConflictAssignments, b: ConflictAssignments): { risk: ConflictRisk; evidence: string[] } {
  if (a.state === "unknown" || b.state === "unknown") return { risk: "unknown", evidence: ["At least one policy has unreadable or unsupported assignment targets."] }
  if (a.state === "unassigned" || b.state === "unassigned") return { risk: "inactive", evidence: ["At least one policy has no include assignments."] }
  const includes = (list: ConflictAssignmentTarget[]) => list.filter(target => target.kind !== "exclude")
  const exclusions = new Set([...a.targets, ...b.targets].filter(target => target.kind === "exclude").map(target => target.id))
  const shared = includes(a.targets).filter(x => includes(b.targets).some(y => x.kind === y.kind && x.id === y.id) && !(x.kind === "group" && exclusions.has(x.id)))
  const evidence = [...new Set(shared.map(target => target.kind === "group" ? `Shared group: ${target.id}` : target.kind === "all-devices" ? "Both include All devices." : "Both include All users."))]
  if (!shared.length) evidence.push("No shared include target was established; different groups or user/device targets may still overlap.")
  if ([...a.targets, ...b.targets].some(target => target.filterId || target.kind === "exclude")) evidence.push("Filters or exclusions require review; their effective membership was not evaluated.")
  if ([...a.targets, ...b.targets].some(target => target.inherited)) evidence.push("Includes assignments reported as inherited from a policy set.")
  return { risk: shared.length ? "overlapping" : "unconfirmed", evidence }
}

export interface NativeConflictSetting {
  id: string
  label: string
  value: Json
  catalog: boolean
}
export interface NativeConflictSettings {
  namespace: string
  settings: Map<string, NativeConflictSetting>
  skipped: number
}

/** A value can be compared without interpreting collection merge semantics or exposing a secret. */
function safe(value: Json | undefined): value is Json {
  if (value === undefined || value === null || value === "****") return false
  if (typeof value === "string" && value.includes("[redacted by TenuVault]")) return false
  if (Array.isArray(value)) return value.every(entry => safe(entry))
  if (!object(value)) return true
  if (/secret|reference/i.test(text(value["@odata.type"])) || value.isEncrypted === true) return false
  return Object.entries(value).every(([key, child]) => !(/password|secret|token|certificate|privatekey|presharedkey/i.test(key) && typeof child === "string") && (child === null || safe(child)))
}

/** Comparable native keys only; intentionally no guessed mappings between policy families. */
export function nativeConflictSettings(folder: string, snapshot: Item): NativeConflictSettings {
  const settings = new Map<string, NativeConflictSetting>()
  if (!(CONFLICT_FOLDERS as readonly string[]).includes(folder)) return { namespace: folder, settings, skipped: 1 }
  let skipped = 0
  const identifiers = new Map<string, string>()
  const add = (key: string, id: string, label: string, value: Json | undefined, catalog = false) => {
    if (!safe(value)) { skipped++; return }
    const previous = identifiers.get(id)
    if (previous !== undefined) { settings.delete(previous); skipped++; return }
    identifiers.set(id, key)
    settings.set(key, { id, label, value, catalog })
  }
  const subtype = text(snapshot["@odata.type"])
  let namespace = folder === "DeviceConfigurations" ? `${folder}:${subtype}` : folder
  if (folder === "ConfigurationPolicies") {
    const platform = text(snapshot.platforms).split(",").map(part => part.trim()).sort().join(",")
    namespace += `:${platform}`
    if (!platform || !Array.isArray(snapshot.settings)) return { namespace, settings, skipped: 1 }
    const roots = snapshot.settings.map(setting => object(setting) && object(setting.settingInstance) ? text(setting.settingInstance.settingDefinitionId) : "")
    const repeatedRoots = new Set(roots.filter((id, index) => roots.indexOf(id) !== index))
    const walk = (instance: Json | undefined, context = "", depth = 0): void => {
      if (!object(instance) || depth > 20) { skipped++; return }
      const id = text(instance.settingDefinitionId)
      if (!id || instance.isEncrypted === true || /secret|reference/i.test(text(instance["@odata.type"]))) { skipped++; return }
      const choice = instance.choiceSettingValue
      const simple = instance.simpleSettingValue
      if (object(choice) && scalar(choice.value) && !/secret|reference/i.test(text(choice["@odata.type"]))) {
        add(`${context}${id}`, id, id, choice.value, true)
        if (Array.isArray(choice.children)) for (const child of choice.children) walk(child, `${context}${id}=${JSON.stringify(choice.value)}/`, depth + 1)
      } else if (object(simple) && scalar(simple.value) && safe(simple)) {
        add(`${context}${id}`, id, id, simple.value, true)
      } else if (object(instance.groupSettingValue) && Array.isArray(instance.groupSettingValue.children)) {
        for (const child of instance.groupSettingValue.children) walk(child, `${context}${id}/`, depth + 1)
      } else skipped++
    }
    for (const [index, setting] of snapshot.settings.entries()) {
      if (repeatedRoots.has(roots[index]!)) skipped++
      else walk(object(setting) ? setting.settingInstance : undefined)
    }
  } else if (folder === "GroupPolicyConfigurations") {
    if (!Array.isArray(snapshot.definitionValues)) return { namespace, settings, skipped: 1 }
    for (const definition of snapshot.definitionValues) {
      if (!object(definition) || typeof definition.enabled !== "boolean" || !Array.isArray(definition.presentationValues) || !safe(definition) ||
        !definition.presentationValues.every(presentation => object(presentation) && object(presentation.presentation) && text(presentation.presentation.id) && scalar(presentation.value) && !presentation.values)) { skipped++; continue }
      const index = adminTemplateIndex({ definitionValues: [definition.enabled ? definition : { ...definition, presentationValues: [] }] })
      if (!index.size) skipped++
      for (const [id, entry] of index) add(id, id, entry.label, entry.value)
    }
  } else {
    if (folder === "DeviceConfigurations" && !subtype) return { namespace, settings, skipped: 1 }
    if (Array.isArray(snapshot.omaSettings)) {
      for (const entry of snapshot.omaSettings) {
        if (!object(entry) || !text(entry.omaUri) || !scalar(entry.value) || !safe(entry) || /base64|xml/i.test(text(entry["@odata.type"]))) { skipped++; continue }
        add(`oma:${text(entry.omaUri)}`, text(entry.omaUri), text(entry.displayName) || text(entry.omaUri), entry.value)
      }
    }
    if ("omaSettings" in snapshot && !Array.isArray(snapshot.omaSettings)) skipped++
    const ignored = new Set([...(typeForFolder(folder)?.readOnly ?? []), "omaSettings", "apps", "appGroupType", "deployedAppCount", "targetedAppManagementLevels"])
    for (const [id, entry] of flatIndex(snapshot)) {
      if (ignored.has(id)) continue
      if (!scalar(entry.value) || !safe({ [id]: entry.value }) || (/payload|content|xml|base64/i.test(id) && typeof entry.value === "string")) { skipped++; continue }
      if (entry.value === "notConfigured" || entry.value === "notSet" || entry.value === "") continue
      add(id, id, entry.label, entry.value)
    }
  }
  return { namespace, settings, skipped }
}

export interface ConflictScanInput { policy: ConflictPolicy; native: NativeConflictSettings }

/** Counts every overlap, retaining a bounded list of setting/policy pairs for the review. */
export function compareTenantSettings(items: ConflictScanInput[], names?: SettingNames, limit = 10_000): Pick<TenantConflictScan, "findings" | "omittedFindings"> {
  const bySetting = new Map<string, Array<{ policy: ConflictPolicy; setting: NativeConflictSetting }>>()
  for (const { policy, native } of items) for (const [key, setting] of native.settings) {
    const lookup = `${native.namespace}\u0000${key}`
    const entries = bySetting.get(lookup) ?? []
    entries.push({ policy, setting })
    bySetting.set(lookup, entries)
  }
  const findings: TenantSettingConflict[] = []
  let omittedFindings = 0
  const display = (setting: NativeConflictSetting) => cut(setting.catalog && typeof setting.value === "string" ? optionDisplayName(setting.value, setting.id, names) : typeof setting.value === "string" ? setting.value : JSON.stringify(setting.value))
  for (const entries of bySetting.values()) {
    const stock = entries.filter(entry => entry.policy.origin === "oib")
    const external = entries.filter(entry => entry.policy.origin === "other")
    const retained = Math.min(stock.length * external.length, Math.max(0, limit - findings.length))
    omittedFindings += stock.length * external.length - retained
    let added = 0
    for (const oib of stock) {
      if (added >= retained) break
      for (const other of external) {
        if (added >= retained) break
        added++
        const id = oib.setting.id
        const category = oib.setting.catalog ? names?.categories?.[id] : undefined
        const description = oib.setting.catalog ? names?.descriptions?.[id] : undefined
        findings.push({
          oibKey: oib.policy.key, otherKey: other.policy.key, settingId: id,
          label: oib.setting.catalog ? definitionLabel(id, names) : oib.setting.label,
          ...(category ? { category } : {}),
          ...(description ? { description } : {}),
          oibValue: display(oib.setting), otherValue: display(other.setting),
          kind: JSON.stringify(canonical(oib.setting.value)) === JSON.stringify(canonical(other.setting.value)) ? "duplicate" : "conflict",
          ...assignmentRisk(oib.policy.assignments, other.policy.assignments),
        })
      }
    }
  }
  return { findings, omittedFindings }
}
