import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"

test.each(["origin/main", "HEAD"])("--update drops only stale translations relative to %s", (base) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "translate-")))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, "scripts")
  const locales = join(root, "src/renderer/locales")
  mkdirSync(scripts)
  mkdirSync(locales, { recursive: true })
  copyFileSync("scripts/translate.mjs", join(scripts, "translate.mjs"))
  writeFileSync(join(scripts, "known-text.mjs"), 'export const updateKnown = en => ({ ...en, known: { app: { title: "New title" } } })')
  writeFileSync(join(scripts, "ui-text.mjs"), 'export const uiFiles = () => ["ui.ts"], hardcodedText = () => []')
  writeFileSync(join(root, "ui.ts"), 'ui("common.save"); ui("common.cancel"); ui("common.add")')

  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args,
  ], { cwd: root })
  const write = (language: string, common: Record<string, string>) => {
    writeFileSync(join(locales, language + ".json"), JSON.stringify({ common, known: { app: { title: "Old title" } } }))
  }
  const read = (language: string) => JSON.parse(readFileSync(join(locales, language + ".json"), "utf8"))
  git("init", "-q")
  write("en", { save: "Save", cancel: "Cancel" })
  write("de", { save: "Speichern", cancel: "Abbrechen" })
  write("fr", { save: "Enregistrer", cancel: "Annuler" })
  git("add", "src")
  git("commit", "-qm", "Initial texts")
  write("en", { save: "Save as", cancel: "Cancel", add: "Add" })
  if (base === "origin/main") {
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    git("commit", "-qam", "Edit English")
  }
  write("de", { save: "Speichern", cancel: "Abbrechen", add: "Hinzufügen" })
  write("fr", { save: "Enregistrer sous", cancel: "Annuler", add: "Ajouter" })
  for (const language of ["es", "nl", "tr"]) write(language, { save: "New", cancel: "Cancel", add: "Add" })

  const result = spawnSync(process.execPath, [join(scripts, "translate.mjs"), "--update"], { encoding: "utf8" })
  expect(result.stderr).toContain('de.json: "common.save" is missing')
  expect(result.status).toBe(1)
  expect(read("de")).toEqual({ common: { cancel: "Abbrechen", add: "Hinzufügen" } })
  expect(read("fr").common.save).toBe("Enregistrer sous")
  expect(read("es")).toEqual({ common: { save: "New", cancel: "Cancel", add: "Add" } })
})
