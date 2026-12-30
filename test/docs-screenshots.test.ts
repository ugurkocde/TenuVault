// @vitest-environment jsdom
import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

const site = "docs-site"
const controls = JSON.parse(readFileSync(join(site, "shared-controls.json"), "utf8"))
const pages = globSync("src/content/docs/**/*.{md,mdx}", { cwd: site })

function dimensions(src: string) {
  const image = readFileSync(join(site, "public", src))
  if (src.endsWith(".png")) return [image.readUInt32BE(16), image.readUInt32BE(20)]
  // The publisher writes lossless WebP. VP8L stores width and height minus one in successive 14-bit fields.
  expect(image.toString("ascii", 8, 16), src).toBe("WEBPVP8L")
  const size = image.readUInt32LE(21)
  return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1]
}

it("keeps every guide illustrated with a captioned, linked screenshot and an in-bounds detail", () => {
  const used = new Set<string>()
  expect(pages.length).toBeGreaterThan(0)
  for (const page of pages) {
    const source = readFileSync(join(site, page), "utf8")
    const markup = source.match(/<figure\b[^>]*>[\s\S]*?<\/figure>/g) ?? []
    const doc = new DOMParser().parseFromString(markup.join(""), "text/html")
    const figures = doc.querySelectorAll<HTMLElement>("figure.docs-screenshot")
    expect(figures.length, page).toBeGreaterThan(0)
    for (const figure of figures) {
      const link = figure.querySelector("a")
      const image = link?.querySelector("img")
      const src = image?.getAttribute("src") ?? ""
      const context = page + " " + src
      expect(src, context).toMatch(/^\/images\/[\w/-]+\.(webp|png)$/)
      expect(link?.getAttribute("href"), context).toBe(src)
      expect(image?.alt.trim(), context).toBeTruthy()
      expect(figure.querySelector("figcaption")?.textContent.trim(), context).toBeTruthy()
      expect(image?.getAttribute("loading"), context).toBe("lazy")
      expect([image?.width, image?.height], context).toEqual(dimensions(src))
      const focus = figure.dataset.focus?.trim().split(/\s+/).map(Number) ?? []
      expect(focus, context).toHaveLength(4)
      const [x, y, w, h] = focus as [number, number, number, number]
      expect(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 100 && y + h <= 100, context).toBe(true)
      const shared = src.match(/\/(shared-[\w-]+)\.webp$/)?.[1]
      if (shared && image) {
        const { label, rect: [left, top, right, bottom] } = controls[figure.dataset.control ?? shared]
        const margins = [left - x * image.width / 100, top - y * image.height / 100,
          (x + w) * image.width / 100 - right, (y + h) * image.height / 100 - bottom]
        expect(Math.min(...margins), context + " " + label).toBeGreaterThanOrEqual(8)
      }
      used.add(src)
    }
  }
  for (const file of globSync("*.webp", { cwd: join(site, "public/images/screenshots") })) {
    expect(used).toContain("/images/screenshots/" + file)
  }
})
