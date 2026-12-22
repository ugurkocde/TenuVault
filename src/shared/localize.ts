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

// An unknown error can fit a pattern by accident: "The credentials returned by Azure are invalid" is not
// "{{1}} returned {{2}}". A value that reads like a sentence gives it away, and a message that is only
// partly translated is worse than an English one. Short patterns are easier to hit and checked more strictly.
const SENTENCE = /\b(is|are|was|were|has|have|had|can|could|cannot|did|does|do|must|should|will|would|may|might|failed|please)\b/i
const ARTICLE = /^(the|an?|this|that|these|those|your|its)\b/i
const PHRASE = /^(no|not|to|from|of|in|on|at|for|with|and|or|if|when|it|there)\b|\b(be|been|not|because|by)\b/i
const SHORT_PATTERN = 4

type Pattern = {
  key: string
  match: RegExp
  fixed: string
  weight: number
  short: boolean
  /**
   * kind: what the collector found, see scripts/known-text.mjs. detail: set apart by punctuation, such as the text
   * after a colon, so it can be anything. leading: the text starts with it and a new sentence follows, so it is a sentence.
   */
  values: Array<{ name: string; kind: "label" | "message" | "value"; detail: boolean; leading: boolean }>
}

function patternOf(key: string, text: string): Pattern {
  const parts = text.split(/{{(\w+)}}/)
  const fixed = parts.filter((_, index) => index % 2 === 0)
  // Of a label and an ID with only a space between them, the label can have several words.
  const group = (index: number) => parts[index * 2 - 1]!.startsWith("label") && fixed[index] === " " && index < fixed.length - 1 ? "(.*)" : "(.*?)"
  return {
    key,
    match: new RegExp(`^${fixed.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).reduce((source, part, index) => source + (index ? group(index) : "") + part, "")}$`, "s"),
    fixed: fixed.reduce((longest, part) => part.length > longest.length ? part : longest, ""),
    weight: fixed.join("").length,
    short: (fixed.join(" ").match(/[A-Za-z]{2,}/g)?.length ?? 0) < SHORT_PATTERN,
    values: parts.filter((_, index) => index % 2 === 1).map((name, index) => {
      const before = fixed[index]!, after = fixed[index + 1]!
      const detail = /[:("'\u201c.]\s*$/.test(before) && (!after || /^\s*[:;,.()"'\u201d]/.test(after))
      const leading = !index && !before && /^ [A-Z]/.test(after)
      return { name, kind: name.startsWith("label") ? "label" : leading || name.startsWith("message") ? "message" : "value", detail, leading }
    }),
  }
}

/** `mark` is a product label. Where the code inserted it, its translation stands between MARKED[0] and MARKED[1]. */
type KnownText = (text: string, mark?: string) => string
export const MARKED = ["\ue002", "\ue003"] as const

/**
 * Recognises finished English text by the catalog. Texts with values match as patterns, the most
 * specific one first. Unknown text is returned unchanged.
 */
export function knownTranslator(english: Catalog, translate: Translate, locale: string): KnownText {
  const texts = new Map<string, string>()
  const patterns: Pattern[] = []
  for (const [key, text] of flattenCatalog(english)) {
    if (!text.includes("{{")) texts.set(text, texts.get(text) ?? key)
    // Numbered values come from text the collector found. Named values belong to say(), which knows its key.
    else if (key.startsWith("known.") && /{{(label|message)?1}}/.test(text)) patterns.push(patternOf(key, text))
  }
  patterns.sort((a, b) => b.weight - a.weight)
  const shown = new Map<string, string>()

  /** "a", "a, b", "a, b and c" or "a or b", or null unless every entry can be translated. */
  const listText = (value: string, entryText: (entry: string) => string | null): string | null => {
    // The last entry after "and" first: a template for one entry could take "b and c" for one.
    for (const [separator, type] of [[/, (?=.* and )| and (?=[^,]*$)/, "conjunction"], [/, /, "unit"], [/,? or |, (?=.* or )/, "disjunction"]] as const) {
      const entries = value.split(separator)
      const shown = entries.length > 1 ? entries.map(entryText) : [null]
      if (!shown.includes(null)) return new Intl.ListFormat(locale, { type }).format(shown as string[])
    }
    return null
  }

  /** One label, or several the code joined with a comma, "and" or "or". */
  const labelText = (value: string, mark?: string): string | null => {
    const key = texts.get(value)
    if (key) return value === mark ? MARKED[0] + translate(key, {}) + MARKED[1] : translate(key, {})
    return listText(value, (entry) => texts.has(entry) ? translate(texts.get(entry)!, {}) : null)
  }

  /** A message the code may have inserted without its full stop. */
  const messageText = (value: string, mark?: string): string => {
    const shown = show(value, mark)
    if (/[.!?]$/.test(value)) return shown
    const list = listText(value, (entry) => { const text = show(entry, mark); return text === entry ? null : text })
    if (list || shown !== value) return list ?? shown
    const whole = show(`${value}.`, mark)
    return whole === `${value}.` ? value : whole.replace(/\.$/, "")
  }

  /** The value to insert, or null when the text only fits the pattern by accident. */
  const valueFor = (value: string, { kind, detail, leading }: Pattern["values"][number], short: boolean, mark?: string): string | null => {
    // Two entries of a list are never one label.
    if (kind === "label" && value.includes("; ")) return null
    const translated = kind === "label" ? labelText(value, mark) : kind === "message" ? messageText(value, mark) : value
    if (translated !== null && translated !== value) return translated
    // "{{label1}} failed" says too little to be recognised without a label the app knows.
    if (kind === "label" && short) return null
    if (detail) return value
    if (SENTENCE.test(value) || ARTICLE.test(value) || leading && /[.!?]$/.test(value) || short && PHRASE.test(value)) return null
    // Any other value can be a name an admin chose. It is never translated.
    return value
  }

  /** Messages the code joined, or null unless every one of them is known. */
  const joined = (text: string, mark?: string): string | null => {
    if (text.length > LONGEST_KNOWN) return null
    const sentences = text.split(/(?<=[.!?]) (?=[a-z"])/i)
    const [parts, separator] = sentences.length > 1 ? [sentences, " "] : [text.split("; "), "; "]
    if (parts.length > 1) {
      const translated = parts.map((part) => show(part, mark))
      return translated.every((part, index) => part !== parts[index]) ? translated.join(separator) : null
    }
    if (!/ .*\w\.$|\)\.$/.test(text)) return null
    const open = text.slice(0, -1), translated = show(open, mark)
    return translated === open ? null : `${translated}.`
  }

  const show = (text: string, mark?: string): string => {
    const entry = mark ? `${mark}\n${text}` : text
    const cached = shown.get(entry)
    if (cached !== undefined) return cached
    let result = text
    const key = texts.get(text)
    if (key) result = translate(key, {})
    // A list of known entries is taken apart first, before a template for one entry can match all of it.
    else if (text.includes("; ") && (result = joined(text, mark) ?? text) !== text) { /* translated */ }
    else if (text.length <= LONGEST_KNOWN) {
      for (const pattern of patterns) {
        if (!text.includes(pattern.fixed)) continue
        const found = pattern.match.exec(text)?.slice(1)
        const values = found?.map((value, index) => valueFor(value, pattern.values[index]!, pattern.short, mark))
        if (!values || values.includes(null)) continue
        result = translate(pattern.key, Object.fromEntries(pattern.values.map(({ name }, index) => [name, values[index]])))
        break
      }
    }
    if (result === text) result = joined(text, mark) ?? text
    if (shown.size > 5000) shown.clear()
    shown.set(entry, result)
    return result
  }
  return show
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
let knownSpeaker: KnownText | null = null

/** Set once per process when its language is known. Null keeps English. */
export function setSpeaker(next: Speaker | null, locale?: string, finished: KnownText | null = null): void {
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

/** known() that also marks where the code inserted a product label, for example to make it a link. */
export function knownMarked(text: string, label: string): string {
  return knownSpeaker ? knownSpeaker(text, label) : text
}

/** Locale for dates, numbers and lists next to say(). */
export function sayLocale(fallback = "en-GB"): string {
  return speakerLocale ?? fallback
}

export type Speakers = Parameters<typeof setSpeaker>

/** Runs a synchronous builder with other speakers. */
export function withSpeaker<T>(speakers: Speakers, build: () => T): T {
  const previous = [speaker, speakerLocale, knownSpeaker] as const
  setSpeaker(...speakers)
  try {
    return build()
  } finally {
    setSpeaker(...previous)
  }
}

/** Runs a builder in English, for text that is sent or stored and must not depend on this computer. */
export function inEnglish<T>(build: () => T): T {
  return withSpeaker([null], build)
}

const HELP_WIDTH = 100
type HelpPart = { text: string; first: string; rest: string } | { line: string }

/** The paragraphs and list items of a PowerShell help header. Keywords, examples and blank lines stay lines. */
export function helpParts(header: string): HelpPart[] {
  const parts: HelpPart[] = []
  let current: { text: string; first: string; rest: string } | null = null
  let example = false
  for (const line of header.split(/\r?\n/)) {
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
  // A Windows build has the scripts with CRLF.
  return lines.join(header.includes("\r\n") ? "\r\n" : "\n") + script.slice(header.length)
}
