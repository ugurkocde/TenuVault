import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { LanguageSetting } from "../../src/renderer/components/LanguageSetting"
import { i18n, languagePreference, languages, resolveLanguage, setLanguage, uiKnown, uiPercent, UiText, uiText } from "../../src/renderer/lib/i18n"

const setPreferences = vi.hoisted(() => vi.fn(async (changes: Record<string, unknown>): Promise<Record<string, unknown>> => ({ ...changes })))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { preferences: { set: setPreferences } } }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("resolves regional variants and falls back to English", () => {
  expect(resolveLanguage("de-AT")).toBe("de")
  expect(resolveLanguage("FR_CA")).toBe("fr")
  expect(resolveLanguage("ja-JP")).toBe("en")
  expect(resolveLanguage("constructor")).toBe("en")
})

it("switches the mounted control offline, remembers the preference and restores system mode", async () => {
  const locale = vi.spyOn(navigator, "language", "get").mockReturnValue("nl-BE")
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(LanguageSetting)))
    const trigger = () => host.querySelector<HTMLButtonElement>("#language-value")!
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    const open = () => act(async () => { trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    const order = ["system", "en", "de", "fr", "es", "nl", "tr"]
    for (const [value, label] of Object.entries({ de: "Sprache", es: "Idioma", tr: "Dil", fr: "Langue", nl: "Taal", en: "Language", system: "Taal" })) {
      await open()
      expect(options()).toHaveLength(7)
      expect(options().filter((option) => option.querySelector('svg[viewBox="0 0 24 16"]'))).toHaveLength(6)
      await act(async () => options()[order.indexOf(value)]!.click())
      expect(host.querySelector("#language-label")!.textContent).toBe(label)
      expect(trigger().textContent).not.toBe("")
      expect(languagePreference()).toBe(value)
      expect(setPreferences).toHaveBeenLastCalledWith({ language: value })
      const tenant = "Contoso & <North> {{name}}"
      expect(i18n.t("runBackupDialog.backUpTenant", { tenant })).toContain(tenant)
      expect(i18n.t("Missing: English fallback.")).toBe("Missing: English fallback.")
    }
    expect(network).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    host.remove()
    locale.mockRestore()
    network.mockRestore()
    setLanguage("system")
    localStorage.removeItem("tenuvault.language")
  }
})

it("uses plurals, regional numbers and elements inside a translated sentence", async () => {
  setLanguage("de")
  const host = document.createElement("div")
  const root = createRoot(host)
  try {
    expect(uiText("common.countDaysAgo", { count: 1 })).toBe("vor 1 Tag")
    expect(uiText("common.countDaysAgo", { count: 3 })).toBe("vor 3 Tagen")
    expect(uiPercent(98.6)).toBe("98,6\u00a0%")
    await act(async () => root.render(createElement(UiText, { id: "damagedBackupFilesNotice.keepACopyOfThe", components: { a: createElement("a", { href: "#x" }) } })))
    expect(host.querySelector("a")?.getAttribute("href")).toBe("#x")
    expect(host.querySelector("a")?.textContent).toBe("Weitere Informationen")
    expect(host.textContent).not.toMatch(/[<>]/)
    setLanguage("en")
    expect(uiPercent(98.6)).toBe("98.6%")
  } finally {
    act(() => root.unmount())
    setLanguage("system")
    localStorage.removeItem("tenuvault.language")
  }
})

it("has every text in every language", () => {
  for (const language of Object.keys(languages)) {
    setLanguage(language as "en")
    expect(uiText("common.allTenants")).not.toBe("common.allTenants")
    expect(uiKnown("Scheduled backups with a read-only Backup Reader that Conditional Access sign-in frequency does not interrupt") === "Scheduled backups with a read-only Backup Reader that Conditional Access sign-in frequency does not interrupt").toBe(language === "en")
  }
  setLanguage("system")
  localStorage.removeItem("tenuvault.language")
})

it("translates known main process text with its values and leaves everything else alone", () => {
  setLanguage("de")
  try {
    expect(uiKnown("Compliance policies")).not.toBe("Compliance policies")
    expect(uiKnown("Throttled by Microsoft, retrying in 5s")).toMatch(/5/)
    expect(uiKnown("Throttled by Microsoft, retrying in 5s")).not.toMatch(/Throttled/)
    expect(uiKnown("Contoso WIN - Defender Antivirus")).toBe("Contoso WIN - Defender Antivirus")
    // A policy an admin named like an interface word keeps its name inside a message.
    expect(uiKnown("\"Security\" is not assigned")).not.toContain("Sicherheit")
    expect(uiKnown("")).toBe("")
    expect(uiKnown(undefined)).toBeUndefined()
    setLanguage("en")
    expect(uiKnown("Throttled by Microsoft, retrying in 5s")).toBe("Throttled by Microsoft, retrying in 5s")
  } finally {
    setLanguage("system")
    localStorage.removeItem("tenuvault.language")
  }
})

it("follows the system language of the main process and keeps it for the next start", () => {
  const locale = vi.spyOn(navigator, "language", "get").mockReturnValue("en-US")
  try {
    setLanguage("system", "de")
    expect(i18n.language).toBe("de")
    expect(languagePreference()).toBe("system")
    setLanguage("fr")
    setLanguage("system")
    expect(i18n.language).toBe("de")
  } finally {
    localStorage.clear()
    setLanguage("system")
    locale.mockRestore()
  }
})

it("returns to the previous language when the main process cannot save the choice", async () => {
  setPreferences.mockRejectedValueOnce(new Error("disk full"))
  setLanguage("en")
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(LanguageSetting)))
    await act(async () => { host.querySelector("#language-value")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    await act(async () => document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[2]!.click())
    expect(host.querySelector("#language-label")!.textContent).toBe("Language")
    expect(languagePreference()).toBe("en")
  } finally {
    act(() => root.unmount())
    host.remove()
    localStorage.clear()
    setLanguage("system")
  }
})

it("takes the system language from the answer of the main process, and only for the latest choice", async () => {
  const locale = vi.spyOn(navigator, "language", "get").mockReturnValue("en-US")
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
  const answers: Array<(value: Record<string, unknown>) => void> = []
  for (let index = 0; index < 2; index++) setPreferences.mockImplementationOnce(() => new Promise((resolve) => { answers.push(resolve) }))
  setLanguage("en")
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const choose = async (index: number) => {
    await act(async () => { host.querySelector("#language-value")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    await act(async () => document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[index]!.click())
  }
  try {
    await act(async () => root.render(createElement(LanguageSetting)))
    await choose(3)
    await choose(0)
    await act(async () => answers[1]!({ language: "system", systemLanguage: "de" }))
    expect(i18n.language).toBe("de")
    await act(async () => answers[0]!({ language: "fr", systemLanguage: "de" }))
    expect(i18n.language).toBe("de")
  } finally {
    act(() => root.unmount())
    host.remove()
    storage.mockRestore()
    localStorage.clear()
    setLanguage("system", "en")
    locale.mockRestore()
  }
})

it("never says one in French when there is none", () => {
  setLanguage("fr")
  try {
    const catalog = i18n.getResourceBundle("fr", "translation") as Record<string, Record<string, unknown>>
    const values = { total: 0, count: 0, selected: 0, updated: 0 }
    let checked = 0
    for (const [section, texts] of Object.entries(catalog)) for (const [name, one] of Object.entries(texts)) {
      if (!name.endsWith("_one") || typeof one !== "string" || one.includes("{{count}}")) continue
      checked++
      const key = `${section}.${name.slice(0, -4)}`
      expect(uiText(key, values), key).toBe(i18n.t(`${key}_other`, values))
    }
    expect(checked).toBeGreaterThan(20)
    expect(uiText("common.countDaysAgo", { count: 0 })).toBe(i18n.t("common.countDaysAgo_one", { count: 0 }))
  } finally {
    setLanguage("system")
    localStorage.clear()
  }
})

it("shows English instead of an empty translation", () => {
  setLanguage("de")
  try {
    i18n.addResource("de", "translation", "test.empty", "")
    i18n.addResource("en", "translation", "test.empty", "Blocked")
    expect(uiText("test.empty")).toBe("Blocked")
  } finally {
    setLanguage("system")
    localStorage.clear()
  }
})
