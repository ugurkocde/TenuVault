import { uiLanguage, uiText } from "@desktop/lib/i18n"
export function listNames(names: readonly string[]): string {
  return new Intl.ListFormat(uiLanguage(), { type: "conjunction" }).format(names)
}

export function needsAccessText(names: readonly string[]): string {
  return uiText("backupAccessHelp.namesNeedMoreAccess", { count: names.length, names: listNames(names) })
}
