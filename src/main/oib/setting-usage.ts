import { settingValueText } from "../../shared/intune/setting-display"
import type { SettingNames } from "../../shared/intune/drift"
import { redactText } from "../../shared/compliance/export"
import type { Item } from "../../shared/intune/registry"
import type { CachedSettingUsage, TenantConflictScan } from "../../shared/oib/tenant-conflicts"
import type { ExplorerTenantSettings } from "../../shared/intune/settings-explorer"

const MAX_USAGE = 100_000
const MAX_USAGE_CHARS = 12_000_000
const MAX_DETAIL_POLICIES = 500
const MAX_VALUE = 500
const object = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value)
const VALUE_KEYS = ["simpleSettingValue", "choiceSettingValue", "simpleSettingCollectionValue", "choiceSettingCollectionValue", "groupSettingValue", "groupSettingCollectionValue"] as const

/** Keep only display-safe values and the shape needed to locate nested setting definitions. */
export function settingUsage(settings: unknown): Item[] {
  const roots: Item[] = []
  const visit = (value: unknown, depth: number) => {
    if (depth > 20 || !object(value) || typeof value.settingDefinitionId !== "string") return
    const id = value.settingDefinitionId
    const key = VALUE_KEYS.find(candidate => Object.hasOwn(value, candidate))
    const payload = key ? value[key] : undefined
    const hidden = (entry: Item) => entry.isEncrypted === true || /secret|reference/i.test(String(entry["@odata.type"] ?? ""))
    if (hidden(value)) {
      roots.push({ id, value: "Value hidden" })
      return
    }
    const display = (entry: unknown): string | number | boolean | null => {
      if (!object(entry) || hidden(entry)) return "Value hidden"
      const field = entry.value
      if (typeof field === "string") {
        if (field === "****" || field.includes("[redacted by TenuVault]") || /(?:passphrase|password|credential|secret|privatekey|presharedkey|token)$/i.test(id)) return "Value hidden"
        return redactText(field).slice(0, MAX_VALUE)
      }
      return typeof field === "boolean" || typeof field === "number" ? field : null
    }
    if (!key) roots.push({ id, value: "Value hidden" })
    else if (object(payload) && Array.isArray(payload.children)) {
      roots.push({ id, choice: key === "choiceSettingValue", value: key === "groupSettingValue" ? "Configured" : display(payload) })
      payload.children.forEach(child => visit(child, depth + 1))
    } else if (Array.isArray(payload)) {
      roots.push({ id, value: key === "groupSettingCollectionValue" ? `${payload.length} groups` : payload.slice(0, 5).map(display) })
      for (const entry of payload) if (object(entry) && Array.isArray(entry.children)) entry.children.forEach(child => visit(child, depth + 1))
    } else roots.push({ id, choice: key === "choiceSettingValue", value: display(payload) })
  }
  if (Array.isArray(settings)) for (const entry of settings) if (object(entry)) visit(entry.settingInstance, 0)
  return roots
}

export function cachedSettingUsage(items: Array<{ policyKey: string; settings: Item[] }>, names?: SettingNames) {
  const settings: CachedSettingUsage[] = []
  let chars = 0
  for (const item of items) {
    const seen = new Set<string>()
    for (const entry of item.settings) {
      const id = String(entry.id)
      const value = settingValueText(entry.value, id, names).slice(0, MAX_VALUE)
      if (entry.choice && /^not[ _-]?(configured|set)$/i.test(value.trim())) continue
      const cached = { policyKey: item.policyKey, id, value }
      const key = JSON.stringify(cached)
      if (seen.has(key)) continue
      chars += key.length + 1
      if (settings.length === MAX_USAGE || chars > MAX_USAGE_CHARS) return { settings, settingsLimited: true }
      settings.push(cached)
      seen.add(key)
    }
  }
  return { settings, settingsLimited: false }
}

const scanSettings = new WeakMap<TenantConflictScan, Map<string, Map<string, string[]>>>()

function settingsById(scan: TenantConflictScan) {
  const cached = scanSettings.get(scan)
  if (cached) return cached
  const index = new Map<string, Map<string, string[]>>()
  for (const setting of scan.settings ?? []) {
    const values = index.get(setting.id) ?? new Map<string, string[]>()
    const all = values.get(setting.policyKey) ?? []
    all.push(setting.value)
    values.set(setting.policyKey, all)
    index.set(setting.id, values)
  }
  scanSettings.set(scan, index)
  return index
}

export function explorerTenantSettings(scan: TenantConflictScan | null, id: string): ExplorerTenantSettings {
  if (!scan?.settings) return { scannedAt: null, partial: false, policies: [] }
  const values = settingsById(scan).get(id)
  const policies = scan.policies.flatMap(policy => {
    const items = values?.get(policy.key)
    return items ? [{ name: policy.name, assignment: policy.assignments.state, values: items, id: policy.id, folder: policy.folder, oib: policy.origin === "oib" }] : []
  }).sort((a, b) => a.name.localeCompare(b.name))
  const partial = !!scan.settingsLimited || policies.length > MAX_DETAIL_POLICIES ||
    scan.coverage.some(coverage => coverage.folder === "ConfigurationPolicies" && coverage.read < coverage.listed) ||
    scan.coverage.some(coverage => coverage.folder === "ConfigurationPolicies" && coverage.status === "unreadable")
  return { scannedAt: scan.scannedAt, partial, policies: policies.slice(0, MAX_DETAIL_POLICIES) }
}

/** Setting IDs the saved scan found configured in at least one policy, or null without a scan. */
export function configuredSettingIds(scan: TenantConflictScan | null): ReadonlySet<string> | null {
  return scan?.settings ? new Set(settingsById(scan).keys()) : null
}
