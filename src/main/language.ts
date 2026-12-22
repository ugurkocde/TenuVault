import { fillText, flattenCatalog, known, knownTranslator, localizedScript, type SayValues, setSpeaker, type Speakers, sourceTranslator, withSpeaker, type Catalog, type Language } from "../shared/localize"

// Loaded only for the language in use. English needs no catalog.
const catalogs: Record<Exclude<Language, "en">, () => Promise<{ default: Catalog }>> = {
  de: () => import("../renderer/locales/de.json"),
  fr: () => import("../renderer/locales/fr.json"),
  es: () => import("../renderer/locales/es.json"),
  nl: () => import("../renderer/locales/nl.json"),
  tr: () => import("../renderer/locales/tr.json"),
}

let request = 0

async function speakersOf(language: Language): Promise<Speakers> {
  if (language === "en") return [null]
  const [english, target] = await Promise.all([import("../renderer/locales/en.json"), catalogs[language]()])
  const texts = new Map(flattenCatalog(target.default))
  const source = new Map(flattenCatalog(english.default))
  const translate = (key: string, values: SayValues) => fillText(texts.get(key) ?? source.get(key) ?? key, values)
  return [sourceTranslator(english.default, translate), language, knownTranslator(english.default, translate, language)]
}

/** Sets the language of dialogs, notifications, the tray and reports. A failed load keeps the current one. */
export async function setMainLanguage(language: Language): Promise<void> {
  const current = ++request
  const speakers = await speakersOf(language)
  if (current === request) setSpeaker(...speakers)
}

/**
 * Loads what a document needs that the window started in `language`, so that a later change does not mix two
 * languages. When the catalog cannot be loaded, the document is still built, with the current language around it.
 */
export async function documentLanguage(language: Language): Promise<<T>(build: () => T) => T> {
  try {
    const speakers = await speakersOf(language)
    return (build) => withSpeaker(speakers, build)
  } catch (error) {
    console.warn("[language]", error)
    return (build) => build()
  }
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
