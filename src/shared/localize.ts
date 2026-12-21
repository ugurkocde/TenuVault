/** Languages of the interface, shared by the window and the main process. See docs/localization.md. */
export const LANGUAGES = {
  en: "English", de: "Deutsch", fr: "Français", es: "Español", nl: "Nederlands", tr: "Türkçe",
}
export type Language = keyof typeof LANGUAGES
export type LanguagePreference = Language | "system"

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "system" || (typeof value === "string" && Object.hasOwn(LANGUAGES, value))
}

export function resolveLanguage(locale: string): Language {
  const code = locale.split(/[-_]/)[0]!.toLowerCase()
  return Object.hasOwn(LANGUAGES, code) ? code as Language : "en"
}

export type Catalog = { [key: string]: string | Catalog }
export type SayValues = Record<string, string | number | null | undefined>
type Translate = (key: string, values: SayValues) => string

export function flattenCatalog(catalog: Catalog, path = ""): Array<[key: string, text: string]> {
  return Object.entries(catalog).flatMap(([name, value]): Array<[string, string]> =>
    typeof value === "string" ? [[path + name, value]] : flattenCatalog(value, `${path}${name}.`))
}

export function fillText(text: string, values: SayValues): string {
  return text.replace(/{{(\w+)}}/g, (placeholder, name: string) => Object.hasOwn(values, name) ? String(values[name] ?? "") : placeholder)
}

/** Longer text is data, such as a response body, and is never searched. */
const LONGEST_KNOWN = 4000

/**
 * Recognises finished English text by the catalog. Texts with values match as patterns, the most
 * specific one first. Unknown text is returned unchanged.
 */
export function knownTranslator(english: Catalog, translate: Translate): (text: string) => string {
  const texts = new Map<string, string>()
  const patterns: Array<{ key: string; match: RegExp; fixed: string; names: Array<{ name: string; quoted: boolean }>; weight: number }> = []
  for (const [key, text] of flattenCatalog(english)) {
    if (!text.includes("{{")) texts.set(text, texts.get(text) ?? key)
    // Numbered values come from text the collector found. Named values belong to say(), which knows its key.
    else if (key.startsWith("known.") && text.includes("{{1}}")) {
      const names: Array<{ name: string; quoted: boolean }> = []
      const source = text.split(/{{(\w+)}}/).map((part, index, parts) => {
        if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        names.push({ name: part, quoted: /["']$/.test(parts[index - 1]!) })
        return "(.*?)"
      }).join("")
      const fixed = text.split(/{{\w+}}/).reduce((longest, part) => part.length > longest.length ? part : longest, "")
      patterns.push({ key, names, fixed, match: new RegExp(`^${source}$`, "s"), weight: text.replace(/{{\w+}}/g, "").length })
    }
  }
  patterns.sort((a, b) => b.weight - a.weight)
  const shown = new Map<string, string>()

  return (text) => {
    const cached = shown.get(text)
    if (cached !== undefined) return cached
    let result = text
    const key = texts.get(text)
    if (key) result = translate(key, {})
    else if (text.length <= LONGEST_KNOWN) {
      for (const pattern of patterns) {
        if (!text.includes(pattern.fixed)) continue
        const values = pattern.match.exec(text)?.slice(1)
        if (!values) continue
        result = translate(pattern.key, Object.fromEntries(pattern.names.map(({ name, quoted }, index) => {
          // Only type, service and plan feature names are translated inside a message. Anything else can be a name an admin chose.
          const label = quoted ? undefined : texts.get(values[index]!)
          return [name, label && /^known\.(intune|services|plans)\./.test(label) ? translate(label, {}) : values[index]]
        })))
        break
      }
    }
    if (shown.size > 5000) shown.clear()
    shown.set(text, result)
    return result
  }
}

/** Finds the translation of an exact English source text, with named placeholders. */
export function sourceTranslator(english: Catalog, translate: Translate): (text: string, values: SayValues) => string {
  const keys = new Map<string, string>()
  for (const [key, text] of flattenCatalog(english)) if (!keys.has(text) || key.startsWith("known.")) keys.set(text, key)
  return (text, values) => {
    const key = keys.get(text)
    return key ? translate(key, values) : fillText(text, values)
  }
}

type Speaker = (text: string, values: SayValues) => string
let speaker: Speaker | null = null
let speakerLocale: string | undefined
let knownSpeaker: ((text: string) => string) | null = null

/** Set once per process when its language is known. Null keeps English. */
export function setSpeaker(next: Speaker | null, locale?: string, finished: ((text: string) => string) | null = null): void {
  speaker = next
  speakerLocale = locale
  knownSpeaker = finished
}

/**
 * Text of shared code that people read, such as PDF reports: English in the code, in the language of
 * the interface when shown. The first argument is always a plain string literal, so that
 * scripts/known-text.mjs can collect it.
 */
export function say(text: string, values: SayValues = {}): string {
  return speaker ? speaker(text, values) : fillText(text, values)
}

/** Finished English text, such as a stored status or a label. Unknown text, like a name, is returned unchanged. */
export function known(text: string): string {
  return knownSpeaker ? knownSpeaker(text) : text
}

/** Locale for dates, numbers and lists next to say(). */
export function sayLocale(fallback = "en-GB"): string {
  return speakerLocale ?? fallback
}

/** Runs a builder in English, for text that is sent or stored and must not depend on this computer. */
export function inEnglish<T>(build: () => T): T {
  const previous = [speaker, speakerLocale, knownSpeaker] as const
  setSpeaker(null)
  try {
    return build()
  } finally {
    setSpeaker(...previous)
  }
}

const HELP_WIDTH = 100
type HelpPart = { text: string; first: string; rest: string } | { line: string }

/** The paragraphs and list items of a PowerShell help header. Keywords, examples and blank lines stay lines. */
export function helpParts(header: string): HelpPart[] {
  const parts: HelpPart[] = []
  let current: { text: string; first: string; rest: string } | null = null
  let example = false
  for (const line of header.split("\n")) {
    const keyword = /^\s*\.([A-Z]+)\b/.exec(line)
    if (keyword) example = keyword[1] === "EXAMPLE"
    if (keyword || example || !line.trim() || /^<#|#>$/.test(line.trim())) {
      current = null
      parts.push({ line })
      continue
    }
    const [, indent, bullet, text] = /^(\s*)(\* |- )?(.*)$/.exec(line)!
    if (!current || bullet || indent!.length < current.rest.length) {
      current = { text: text!.trim(), first: indent! + (bullet ?? ""), rest: indent! + " ".repeat(bullet?.length ?? 0) }
      parts.push(current)
    } else current.text += ` ${text!.trim()}`
  }
  return parts
}

/** A setup script with its help header in the interface language. The code itself never changes. */
export function localizedScript(script: string): string {
  const header = /^<#[\s\S]*?#>/.exec(script)?.[0]
  if (!header || !knownSpeaker) return script
  const lines = helpParts(header).flatMap((part) => {
    if ("line" in part) return [part.line]
    const words = known(part.text).replaceAll("#>", "").split(" ")
    const wrapped: string[] = []
    let line = part.first + words[0]
    for (const word of words.slice(1)) {
      // A line that starts with a dot would read as a help keyword.
      if (line.length + word.length < HELP_WIDTH || word.startsWith(".")) line += ` ${word}`
      else {
        wrapped.push(line)
        line = part.rest + word
      }
    }
    return [...wrapped, line]
  })
  return lines.join("\n") + script.slice(header.length)
}
