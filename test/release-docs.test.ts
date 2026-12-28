import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

it("retires the five 0.7 notices only after publication and preserves other versions", async () => {
  const { finalizeDocs } = await import("../docs-site/scripts/finalize-0.7.mjs" as string)
  const site = mkdtempSync(join(tmpdir(), "tv-release-docs-"))
  try {
    const config = join(site, "astro.config.mjs")
    const docs = join(site, "src/content/docs")
    cpSync("docs-site/astro.config.mjs", config)
    cpSync("docs-site/src/content/docs", docs, { recursive: true })
    const pages = ["licensing/index", "settings", "getting-started/multiple-admins", "mcp/index", "mcp/clients"]
    const contents = () => pages.map(page => readFileSync(join(docs, page + ".md"), "utf8"))
    const initial = readFileSync(config, "utf8")
    const stable = { tagName: "v0.7.0", isDraft: false, isPrerelease: false, publishedAt: "2026-12-30T00:00:00Z" }
    if (!initial.includes("remarkNightly")) {
      expect(contents().join("")).not.toContain("nightly-0.7")
      expect(finalizeDocs(site, stable)).toBe(false)
      return
    }

    writeFileSync(join(docs, "future.mdx"), "<!-- nightly-0.8 -->\n")
    const before = contents()
    for (const change of [{ isDraft: true }, { isPrerelease: true }, { tagName: "v0.6.6" }, { publishedAt: null }]) {
      expect(() => finalizeDocs(site, { ...stable, ...change })).toThrow("has not published")
    }
    expect(contents()).toEqual(before)
    expect(readFileSync(config, "utf8")).toBe(initial)
    expect(finalizeDocs(site, stable)).toBe(true)
    expect(contents()).toEqual(before.map(page => page.replace(/<!-- nightly-0\.7 -->\r?\n\r?\n/, "")))
    expect(readFileSync(join(docs, "future.mdx"), "utf8")).toBe("<!-- nightly-0.8 -->\n")
    expect(readFileSync(config, "utf8")).not.toContain("remarkNightly")
    expect(finalizeDocs(site, stable)).toBe(false)
  } finally {
    rmSync(site, { recursive: true, force: true })
  }
})
