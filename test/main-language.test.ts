import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"

const electron = vi.hoisted(() => ({ showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 0 })), showSaveDialog: vi.fn(async (..._args: unknown[]) => ({ canceled: true })) }))
vi.mock("electron", () => ({ dialog: electron }))
import { documentLanguage, nativeText, setMainLanguage, setupScriptFile } from "../src/main/language"
import { dialog, noticeText } from "../src/main/native-dialog"
import { nothingReadReason } from "../src/shared/backup-outcomes"
import { comparisonReadNotices, comparisonReadNoticesText } from "../src/shared/intune/backup-read-coverage"
import { helpParts, inEnglish, say } from "../src/shared/localize"

const script = readFileSync("resources/New-TenuVaultDesktopApp.ps1", "utf8")
afterEach(() => setMainLanguage("en"))

describe("main process language", () => {
  it("translates dialogs and notices but not names, paths or the parent window", async () => {
    await setMainLanguage("de")
    class Window {}
    const parent = new Window()
    await dialog.showMessageBox(parent as never, { message: "Contoso", detail: "/Users/megan/Backups", buttons: ["Cancel"], title: "Import settings" })
    const [window, options] = electron.showMessageBox.mock.calls[0]!
    expect(window).toBe(parent)
    expect(options).toMatchObject({ message: "Contoso", detail: "/Users/megan/Backups", buttons: ["Abbrechen"] })
    expect((options as { title: string }).title).not.toBe("Import settings")
    expect(noticeText({ title: "Drift scan ready" }).title).not.toBe("Drift scan ready")
  })

  it("keeps English without a catalog and inside inEnglish", async () => {
    expect(nativeText("Cancel")).toBe("Cancel")
    await setMainLanguage("tr")
    expect(say("Contents")).not.toBe("Contents")
    expect(inEnglish(() => say("Contents"))).toBe("Contents")
    expect(say("Contents")).not.toBe("Contents")
  })

  it("applies only the last of two overlapping changes", async () => {
    await Promise.all([setMainLanguage("fr"), setMainLanguage("en")])
    expect(nativeText("Cancel")).toBe("Cancel")
  })
})

describe("native texts", () => {
  it.each(["de", "fr", "es", "nl", "tr"] as const)("shows the tray and import dialogs in %s", async (language) => {
    const texts = ["Open TenuVault", "Back up all tenants now", "Next backup: Contoso, Mon 02:00", "No scheduled backups", "Backups also run when TenuVault is closed", "Quit TenuVault", "Import locally", "Import 3 policy snapshots?", "Discard 2 pending copies for contoso?"]
    await setMainLanguage(language)
    for (const text of texts) expect(nativeText(text), text).not.toBe(text)
    expect(nativeText("Next backup: Contoso, Mon 02:00")).toContain("Contoso, Mon 02:00")
  })

  it("does not rewrite unknown errors, names or long data", async () => {
    await setMainLanguage("de")
    for (const text of ["The backup location could not be read: Authentication failed. Please sign in.", "Strange failure in the service. Nothing was changed.", "The credentials returned by Azure are invalid", "Tenant app was not found.", "The request is uncertain", "The tenant or app was not found.", "Win11 or later", "x: y", "a".repeat(200_000)]) expect(nativeText(text)).toBe(text)
  })
})

describe("messages the app joins", () => {
  it("translates both sentences or none", async () => {
    await setMainLanguage("de")
    expect(nativeText("The sign-in was cancelled in the browser. Sign in again to continue. Nothing was changed.")).not.toMatch(/cancelled|changed/)
    const reason = nothingReadReason([{ outcome: "skipped", cause: "license" }, { outcome: "skipped", cause: "license" }] as never, { mode: "delegated", settingsPage: "Services and permissions" })
    expect(reason).toBe("Nothing could be read. Every selected type was left out because the tenant has no license for the product or never set it up.")
    expect(nativeText(reason)).not.toMatch(/left out|license|because/)
  })

  it("names the types that were not compared", async () => {
    const coverage = { unknownTypes: ["AppCategories"], legacyReadFailure: false } as never
    expect(comparisonReadNoticesText(coverage)).toEqual(comparisonReadNotices(coverage))
    await setMainLanguage("de")
    expect(comparisonReadNoticesText(coverage).join(" ")).toContain("App-Kategorien")
    expect(comparisonReadNotices(coverage).join(" ")).toContain("App Categories")
  })
})

describe("names that read like a message of the app", () => {
  it("translates an error the app inserts, but never a name", async () => {
    await setMainLanguage("de")
    expect(nativeText("Backup failed")).toBe("Sicherung fehlgeschlagen")
    // An assignment filter, a distribution list and a policy, all named "Backup failed".
    for (const text of ["Check include filter \u201cBackup failed\u201d: this PC must match its rule.", "Intune cannot assign \"Backup failed\": it is a distribution list.", "\"Backup failed\" could not be read (Backup failed). Nothing was created; try again."]) {
      expect(nativeText(text), text).not.toBe(text)
      expect(nativeText(text), text).toMatch(/[\u201c"]Backup failed[\u201d"]/)
    }
    expect(nativeText("Delivery failed: Backup failed")).not.toContain("Backup failed")
    // What an admin wrote as a reason stays.
    expect(nativeText("Discarded: Backup failed")).toContain("Backup failed")
  })

  it("joins several services in the language", async () => {
    await setMainLanguage("de")
    expect(nativeText("Turn on Intune or Entra Conditional Access for this tenant in Settings before opening this tenant's restore history.")).toContain("Intune oder Entra Conditional Access")
    await setMainLanguage("tr")
    expect(nativeText("Turn on Intune or Entra Conditional Access for this tenant in Settings before opening this tenant's restore history.")).toContain("Intune veya Entra Conditional Access")
  })
})

describe("documents the window started", () => {
  it("keeps one language when the setting changes meanwhile", async () => {
    await setMainLanguage("de")
    const german = await documentLanguage("de")
    await setMainLanguage("fr")
    expect(german(() => say("Contents"))).toBe("Inhalt")
    expect(say("Contents")).not.toBe("Inhalt")
    expect((await documentLanguage("en"))(() => say("Contents"))).toBe("Contents")
  })
})

describe("names in messages", () => {
  it.each(["de", "fr", "es", "nl", "tr"] as const)("keeps a tenant named like an interface word in %s", async (language) => {
    await setMainLanguage(language)
    expect(nativeText("App categories")).not.toBe("App categories")
    expect(say("Scheduled backup of {{tenant}} failed", { tenant: "App categories" })).toContain("App categories")
    expect(nativeText("Latest complete backup App categories.")).toContain("App categories")
    // A type name that the code inserts is translated.
    expect(nativeText("Assignments cannot be set for App categories by a change set.")).not.toContain("App categories")
  })
})

describe("setup script help", () => {
  it.each(["de", "fr", "es", "nl", "tr"] as const)("translates only the help header into %s", async (language) => {
    expect(setupScriptFile(script)).toBe(script)
    await setMainLanguage(language)
    const saved = setupScriptFile(script)
    expect(saved.startsWith("\ufeff<#\n.SYNOPSIS\n")).toBe(true)
    const code = (text: string) => text.slice(text.indexOf("#>"))
    const keywords = (text: string) => text.slice(0, text.indexOf("#>")).split("\n").filter((line) => /^\s*\./.test(line) && !line.includes("./"))
    expect(code(saved)).toBe(code(script))
    expect(keywords(saved)).toEqual(keywords(script))
    expect(saved).not.toContain("Creates the app registration the TenuVault desktop app signs in with.")
  })

  it.each(["BackupReader", "CloudBackup", "DesktopApp", "NotificationWatcher", "Storage"])("translates New-TenuVault%s.ps1 the same way with Windows line endings", async (name) => {
    // Git checks the scripts out with CRLF on Windows, and the build takes them as they are.
    const unix = readFileSync(`resources/New-TenuVault${name}.ps1`, "utf8").replaceAll("\r\n", "\n")
    const windows = unix.replaceAll("\n", "\r\n")
    for (const language of ["en", "de", "fr", "es", "nl", "tr"] as const) {
      await setMainLanguage(language)
      expect(setupScriptFile(windows)).toBe(setupScriptFile(unix).replaceAll("\n", "\r\n"))
    }
  })

  it("keeps every line of the header in the parsed parts", () => {
    const header = script.slice(0, script.indexOf("#>") + 2)
    const words = (text: string) => text.split(/\s+/).filter(Boolean).join(" ")
    expect(words(helpParts(header).map((part) => "line" in part ? part.line : part.first + part.text).join("\n"))).toBe(words(header))
  })
})
