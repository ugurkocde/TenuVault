import { uiLanguage, uiText } from "./i18n"

const units = ["day", "hour", "minute", "second"] as const

/** "3h 50m" in the interface language. Shows exactly the given parts, so the caller decides about zeros. */
export function durationText(parts: Partial<Record<(typeof units)[number], number>>): string {
  return units.flatMap((unit) => {
    const value = parts[unit]
    return value === undefined ? [] : [new Intl.NumberFormat(uiLanguage(), { style: "unit", unit, unitDisplay: "narrow", useGrouping: false }).format(value)]
  }).join(" ")
}

/** Running time of a task: "5s", then "2m 5s". */
export function elapsedText(seconds: number): string {
  return seconds < 60 ? durationText({ second: seconds }) : durationText({ minute: Math.floor(seconds / 60), second: seconds % 60 })
}

/** Brokered listings count manifest entries without reading file lengths. */
export function backupSizeText(backup: { shared?: boolean; size?: number }): string {
  return backup.size == null || (backup.shared && backup.size === 0) ? uiText("backup.notRecorded") : sizeText(backup.size)
}

/** File size such as "22.5 MB", with the decimal separator of the interface language. */
export function sizeText(bytes: number): string {
  const units = ["common.sizeInB", "common.sizeInKb", "common.sizeInMb", "common.sizeInGb"]
  let size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  let unit = size ? 0 : 1
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  const digits = unit === 0 || !size || size >= 10 ? 0 : 1
  return uiText(units[unit]!, { size: decimalText(size, digits) })
}

/** A number with a fixed number of decimals, like toFixed() in the interface language. */
export function decimalText(value: number, digits: number): string {
  return new Intl.NumberFormat(uiLanguage(), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }).format(value)
}
