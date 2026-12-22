import { createInstance } from "i18next"
import { cloneElement, Fragment, useSyncExternalStore, type ReactElement, type ReactNode } from "react"
import { known, knownTranslator, LANGUAGES, resolveLanguage, setSpeaker, sourceTranslator, type Language, type LanguagePreference } from "../../shared/localize"
import en from "../locales/en.json"
import de from "../locales/de.json"
import es from "../locales/es.json"
import fr from "../locales/fr.json"
import nl from "../locales/nl.json"
import tr from "../locales/tr.json"

export const languages = LANGUAGES
export type { Language }
export type Preference = LanguagePreference
const key = "tenuvault.language"

export { resolveLanguage }

export function languagePreference(): Preference {
  if (typeof window === "undefined") return "system"
  try {
    const saved = localStorage.getItem(key)
    if (saved && Object.hasOwn(languages, saved)) return saved as Language
  } catch {
    // System language also works without persistent storage.
  }
  return "system"
}

// The main process resolves the system language for both. Until it answers, the window uses its last answer.
const systemKey = "tenuvault.systemLanguage"
let system: Language | undefined
function systemLanguage(): Language {
  if (system) return system
  try {
    const saved = localStorage.getItem(systemKey)
    if (saved && Object.hasOwn(languages, saved)) return saved as Language
  } catch {
    // Resolved here instead.
  }
  return resolveLanguage(globalThis.navigator?.language ?? "en")
}

let current = languagePreference()
function selectedLanguage(preference: Preference) {
  return preference === "system" ? systemLanguage() : preference
}

// en.json holds the source text. A key missing in another language falls back to English.
export const i18n = createInstance()
void i18n.init({
  lng: selectedLanguage(current),
  fallbackLng: "en",
  resources: {
    en: { translation: en },
    de: { translation: de },
    fr: { translation: fr },
    es: { translation: es },
    nl: { translation: nl },
    tr: { translation: tr },
  },
  initAsync: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  // An empty translation falls back to English, so that a reason why something is blocked is never empty.
  returnEmptyString: false,
})

/** For dates and numbers. Undefined keeps the regional format of the system. */
export function uiLocale(): string | undefined {
  if (current === "system" || navigator.language.startsWith(current)) return undefined
  return current
}

/** For lists, plurals and relative times, which are words and must match the interface language. */
export function uiLanguage(): string {
  return i18n.language === "en" ? "en-GB" : i18n.language
}

/** 98.6 as "98.6%", or "98,6 %" in German. */
export function uiPercent(value: number, minimumFractionDigits = 0): string {
  return new Intl.NumberFormat(uiLanguage(), { style: "percent", minimumFractionDigits, maximumFractionDigits: 1 }).format(value / 100)
}

/** Applies a preference in the window. Local storage is only a copy, so that the next start opens in the right language. */
export function setLanguage(preference: Preference, resolvedSystem?: Language) {
  current = preference
  system = resolvedSystem ?? system
  try {
    localStorage.setItem(key, preference)
    if (system) localStorage.setItem(systemKey, system)
  } catch {
    // Still apply the choice for this session.
  }
  const language = selectedLanguage(preference)
  if (language !== i18n.language) void i18n.changeLanguage(language)
}

export type UiValues = Record<string, string | number | null | undefined>
/** Takes a key from locales/en.json. Plural keys end in _one and _other there and need a numeric `count`. */
export type UiTranslate = (key: string | UiKey, values?: UiValues) => string

/**
 * A key kept in a constant. It is a string at runtime but not to the compiler, so that comparing,
 * storing or exporting it instead of showing it with ui() is a type error.
 */
export type UiKey = { readonly uiKey: unique symbol }

const translate: UiTranslate = (key, values) => {
  // French counts zero as singular. A singular text without the number, such as "the only item", is wrong for zero.
  if (values?.count === 0) {
    const one = i18n.getResource(i18n.language, "translation", `${key as string}_one`) as string | undefined
    if (one && !one.includes("{{count}}")) return i18n.t(`${key as string}_other`, values)
  }
  return i18n.t(key as string, values ?? {})
}

/** Translates in a component and renders it again when the language changes. */
export function useUiText(): UiTranslate {
  const language = useSyncExternalStore(subscribe, currentLanguage, currentLanguage)
  // A new function per language, so that memos depending on it follow the language too.
  return translators[language] ??= (key, values) => translate(key, values)
}

const translators: Record<string, UiTranslate> = {}
const currentLanguage = () => i18n.language
function subscribe(changed: () => void) {
  i18n.on("languageChanged", changed)
  return () => i18n.off("languageChanged", changed)
}

const inLanguage = sourceTranslator(en, translate)
function followLanguage() {
  // The matcher keeps what it translated, so every language needs its own.
  if (i18n.language === "en") setSpeaker(null)
  else setSpeaker(inLanguage, i18n.language, knownTranslator(en, translate, i18n.language))
}
i18n.on("languageChanged", followLanguage)
followLanguage()

function translateKnown(text: string): string {
  if (i18n.exists(text)) return translate(text)
  return known(text)
}

/**
 * Shows text that shared code or the main process wrote in English, such as a type name, a status or
 * an error. Known text is translated, everything else is returned unchanged.
 */
export function uiKnown(text: string | UiKey): string
export function uiKnown(text: string | UiKey | null | undefined): string | undefined
export function uiKnown(value: string | UiKey | null | undefined) {
  const text = value as string | null | undefined
  // An empty text stays empty.
  return text ? translateKnown(text) : text ?? undefined
}

/** Translates outside components, at the moment of the call. Never call it while a module loads. */
export const uiText: UiTranslate = translate

/** The English text of a key, for scripts, exports and stored records that never follow the language. */
export function uiEnglish(key: string | UiKey, values: UiValues = {}): string {
  return i18n.getFixedT("en")(key as string, values)
}

/** A sentence with elements inside it: <a>...</a> in the catalog text takes the element named "a". */
export function UiText({ id, values = {}, components = {} }: {
  id: string
  values?: Record<string, ReactNode>
  components?: Record<string, ReactElement>
}) {
  const ui = useUiText()
  const slots = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, name === "count" && typeof value === "number" ? value : `\ue000${name}\ue001`])) as UiValues
  const render = (source: string): ReactNode[] => source.split(/(<(\w+)>.*?<\/\2>|\ue000\w+\ue001)/s).flatMap((part, index): ReactNode[] => {
    // split() also returns the tag name captured inside each match.
    if (index % 3 === 2 || !part) return []
    if (part.startsWith("\ue000")) return [<Fragment key={index}>{values[part.slice(1, -1)]}</Fragment>]
    const tag = index % 3 === 1 ? /^<(\w+)>(.*)<\/\1>$/s.exec(part) : null
    const element = tag ? components[tag[1]!] : undefined
    return [tag && element ? cloneElement(element, { key: index }, ...render(tag[2]!)) : part]
  })
  return <>{render(ui(id, slots))}</>
}

// Marks a key kept in a constant, so that scripts/translate.mjs can check it. Show it with ui().
export function uiSource(key: string): UiKey {
  return key as unknown as UiKey
}
