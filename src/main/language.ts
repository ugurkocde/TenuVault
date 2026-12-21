import { fillText, flattenCatalog, known, knownTranslator, localizedScript, setSpeaker, sourceTranslator, type Catalog, type Language } from "../shared/localize"

// Loaded only for the language in use. English needs no catalog.
const catalogs: Record<Exclude<Language, "en">, () => Promise<{ default: Catalog }>> = {
  de: () => import("../renderer/locales/de.json"),
  fr: () => import("../renderer/locales/fr.json"),
  es: () => import("../renderer/locales/es.json"),
  nl: () => import("../renderer/locales/nl.json"),
  tr: () => import("../renderer/locales/tr.json"),
}

let request = 0

/** Sets the language of dialogs, notifications, the tray and reports. A failed load keeps the current one. */
export async function setMainLanguage(language: Language): Promise<void> {
  const current = ++request
  if (language === "en") {
    setSpeaker(null)
    return
  }
  const [english, target] = await Promise.all([import("../renderer/locales/en.json"), catalogs[language]()])
  if (current !== request) return
  const texts = new Map(flattenCatalog(target.default))
  const source = new Map(flattenCatalog(english.default))
  const translate = (key: string, values: Record<string, string | number | null | undefined>) => fillText(texts.get(key) ?? source.get(key) ?? key, values)
  setSpeaker(sourceTranslator(english.default, translate), language, knownTranslator(english.default, translate))
}

/** Translates text the code writes in English, line by line. Unknown lines, such as names and paths, stay as they are. */
export function nativeText(text: string): string {
  return text.split("\n").map((line) => line && known(line)).join("\n")
}

/** A setup script to save. Windows PowerShell reads a file without a byte order mark in the local code page. */
export function setupScriptFile(script: string): string {
  const text = localizedScript(script)
  return text === script ? script : `\ufeff${text}`
}
