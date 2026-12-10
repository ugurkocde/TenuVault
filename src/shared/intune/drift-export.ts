import { REDACTED, redactSecrets } from "../compliance/export"
import { comparisonReadNotices, comparisonTypeName, LEGACY_COMPARISON_NOTICE } from "./backup-read-coverage"
import type { Drift, DriftResult } from "./drift"
import { formatValue, settingLabel } from "./drift-format"

/**
 * Drift reports as files: one CSV row per changed setting (added and deleted items get one row
 * without a setting), and JSON with the same rows nested under their items.
 */

/** "drift-contoso-backup-2026-10-06-020000-to-backup-2026-10-07-020000", without an extension. */
export function driftExportName(result: Pick<DriftResult, "baseline" | "comparison">, tenantName?: string): string {
  const slug = (tenantName ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]+/g, "-")
  return ["drift", slug, `${safe(result.baseline.id)}-to-${safe(result.comparison.id)}`].filter(Boolean).join("-")
}

/** A value as one line of text: readable for scalars and choices, compact JSON for objects. */
function valueText(value: unknown, definitionId: string | undefined, names: DriftResult["settingNames"], property?: string): string {
  const formatted = formatValue(value, definitionId, names, property)
  if (formatted.kind === "empty") return ""
  if (formatted.kind === "json") return JSON.stringify(value)
  return formatted.text
}

/**
 * A changed value with secrets replaced, as in every other export. The drift comparison keeps
 * values as recorded, so the setting's own path is checked too: a value under a secret-named
 * property (wifiPassword) is secret even when the value itself is a bare string.
 */
function redactedValue(field: string, value: unknown): unknown {
  if (value === undefined || value === null) return value
  const encrypted = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(encrypted)
    if (!item || typeof item !== "object") return item
    const source = item as Record<string, unknown>
    return Object.fromEntries(Object.entries(source).map(([key, child]) => [key, source.isEncrypted === true && key === "value" && child !== null ? REDACTED : encrypted(child)]))
  }
  // Property names only: the text inside brackets is an ID or index (a setting definition ID names no secret).
  const segments = field.replace(/\[[^\]]*\]/g, "").split(".").filter(Boolean)
  let wrapped: unknown = encrypted(value)
  for (const segment of [...segments].reverse()) wrapped = { [segment]: wrapped }
  let redacted: unknown = redactSecrets(wrapped)
  for (const segment of segments) {
    if (!redacted || typeof redacted !== "object") break
    redacted = (redacted as Record<string, unknown>)[segment]
  }
  return redacted
}

function settingRows(drift: Drift, names: DriftResult["settingNames"]) {
  return (drift.changes ?? []).map((original) => {
    const secret = (value: unknown) => original.secret === true && value !== undefined && value !== null ? REDACTED : redactedValue(original.field, value)
    const change = { ...original, oldValue: secret(original.oldValue), newValue: secret(original.newValue) }
    const { label, path, definitionId, property } = settingLabel(change, names)
    return {
      setting: label,
      path,
      before: valueText(change.oldValue, definitionId, names, property),
      after: valueText(change.newValue, definitionId, names, property),
      beforeRaw: change.oldValue,
      afterRaw: change.newValue,
    }
  })
}

const CSV_HEADERS = ["Item", "Item type", "Change", "Severity", "Previous name", "Setting", "Setting path", "Before", "After", "Item ID"]

function csvCell(value: string): string {
  // Cells starting with formula characters are prefixed, so spreadsheets show them as text; negative numbers stay numbers.
  const text = /^[=+@\t\r]|^-(?!\d+(?:\.\d+)?$)/.test(value) ? `'${value}` : value
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function driftCsv(result: Pick<DriftResult, "drifts" | "settingNames" | "unknownTypes" | "largeFolders" | "legacyReadFailure">): string {
  const rows: string[][] = []
  if (result.legacyReadFailure) rows.push([LEGACY_COMPARISON_NOTICE, "", "Coverage warning", "", "", "", "", "", "", ""])
  for (const folder of new Set([...result.unknownTypes ?? [], ...result.largeFolders ?? []])) {
    rows.push(["", comparisonTypeName(folder), "Not compared", "", "", "", "", "", "", ""])
  }
  for (const drift of result.drifts) {
    const item = [drift.configName, drift.type, drift.changeType, drift.severity, drift.previousName ?? ""]
    const settings = settingRows(drift, result.settingNames)
    if (settings.length === 0) rows.push([...item, "", "", "", "", drift.configId])
    for (const setting of settings) rows.push([...item, setting.setting, setting.path, setting.before, setting.after, drift.configId])
  }
  return [CSV_HEADERS, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")
}

/** `filter` describes the Drift Detection page filter when the report holds only the changes it showed. */
export function driftJson(result: DriftResult, tenantName: string | undefined, exportedAt = new Date().toISOString(), filter?: string): string {
  const unknownTypes = [...new Set([...result.unknownTypes ?? [], ...result.largeFolders ?? []])]
  const coverageNotices = comparisonReadNotices({ unknownTypes, legacyReadFailure: result.legacyReadFailure })
  return JSON.stringify({
    exportedAt,
    tenant: tenantName ?? null,
    ...(filter ? { filter } : {}),
    scannedAt: result.lastScan,
    baseline: result.baseline,
    comparison: result.comparison,
    counts: {
      added: result.drifts.filter((drift) => drift.changeType === "added").length,
      modified: result.drifts.filter((drift) => drift.changeType === "modified").length,
      deleted: result.drifts.filter((drift) => drift.changeType === "deleted").length,
    },
    warnings: result.warnings,
    ...(unknownTypes.length ? { unknownTypes } : {}),
    ...(result.legacyReadFailure ? { legacyReadFailure: true } : {}),
    ...(coverageNotices.length ? { coverageNotices } : {}),
    items: result.drifts.map((drift) => ({
      name: drift.configName,
      ...(drift.previousName ? { previousName: drift.previousName } : {}),
      type: drift.type,
      change: drift.changeType,
      severity: drift.severity,
      id: drift.configId,
      backupFile: drift.backupFile ?? null,
      settings: settingRows(drift, result.settingNames),
    })),
  }, null, 2)
}
