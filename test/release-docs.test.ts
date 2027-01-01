import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { parseReleaseNotes } from "../src/main/whats-new"

it("shows the 0.7 upgrade and plan changes in What's new", () => {
  const notes = readFileSync(".github/release-notes/v0.7.0.md", "utf8")
  const { changes } = parseReleaseNotes(notes + "\n## Changes\n\n- feat: Generated title\n")
  const text = changes.map(change => change.text).join("\n")
  expect(text).toContain("New S3 destinations use TenuVault encryption by default")
  expect(text).toContain("Azure settings sync")
  expect(text).toContain("individual roles")
  expect(text).toContain("Enterprise for audit access and CIS fixes")
  expect(text).toContain("12 months from issue")
  expect(text).not.toContain("Generated title")
})

it("retires the 0.7 notices and previous stable labels only after stable publication", async () => {
  const { finalizeDocs } = await import("../docs-site/scripts/finalize-0.7.mjs" as string)
  const root = mkdtempSync(join(tmpdir(), "tv-release-docs-"))
  try {
    const config = "docs-site/astro.config.mjs"
    const docs = "docs-site/src/content/docs"
    for (const path of [config, docs, "README.md"]) cpSync(path, join(root, path), { recursive: true })
    const read = (file: string) => readFileSync(join(root, file), "utf8")
    const write = (file: string, text: string) => writeFileSync(join(root, file), text)
    const future = docs + "/future.mdx"
    write(future, "<!-- nightly-0.8 -->\n")
    const files = [config, "README.md", ...globSync(docs + "/**/*.md{,x}", { cwd: root })]
    const before = files.map(read)
    const stable = { tag_name: "v0.7.0", draft: false, prerelease: false, published_at: "2027-01-01T00:00:00Z" }
    for (const change of [{ draft: true }, { prerelease: true }, { tag_name: "v0.6.6" }, { published_at: null }, { published_at: "bad" }]) {
      expect(() => finalizeDocs(root, { ...stable, ...change })).toThrow("has not published")
    }
    expect(files.map(read)).toEqual(before)

    if (read(config).includes("remarkNightly")) {
      // A changed registration must be reviewed before any files are written.
      const original = read(config)
      write(config, original.replace("remarkFaq, remarkNightly", "remarkNightly, remarkFaq"))
      expect(() => finalizeDocs(root, stable)).toThrow("plugin registration")
      write(config, original)
      expect(files.map(read)).toEqual(before)
      expect(finalizeDocs(root, stable)).toBeGreaterThan(3)
    }

    expect(files.map(read).join("\n")).not.toMatch(/nightly-0\.7|nightly-roles|remarkNightly|stable version,? 0\.6\.6/i)
    expect(read(config)).toMatch(/remarkPlugins: \[[^\]]*\bremarkFaq\b/)
    expect(read(future)).toBe("<!-- nightly-0.8 -->\n")
    expect(read(docs + "/settings.md")).toContain("Azure settings sync")
    expect(read(docs + "/getting-started/service-roles.md")).toContain("-EnableRoles")
    expect(finalizeDocs(root, stable)).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
