import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

/** The content of a published Settings Catalog, as .github/scripts/settings-catalog.mjs writes it. */
export interface CatalogContent {
  categories?: Record<string, { n: string; p?: string }>
  settings: Record<string, { n?: string; d?: string; c?: string; o?: Record<string, string> }>
}

/** The compressed catalog and its meta (format 1, en-US). */
export function catalogFiles(content: CatalogContent, generatedAt = "2026-09-01T00:00:00.000Z") {
  const gzip = gzipSync(JSON.stringify({ format: 1, locale: "en-US", categories: content.categories ?? {}, settings: content.settings }))
  const meta = { format: 1, locale: "en-US", generatedAt, file: "catalog.json.gz", sha256: createHash("sha256").update(gzip).digest("hex"), size: gzip.byteLength, settings: Object.keys(content.settings).length, categories: Object.keys(content.categories ?? {}).length }
  return { gzip, meta }
}

/** Writes a catalog in the published layout (`v1/en-US/`), which a local source and the saved cache both use. */
export function writeCatalog(root: string, content: CatalogContent, generatedAt?: string) {
  const { gzip, meta } = catalogFiles(content, generatedAt)
  const dir = join(root, "v1", "en-US")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "catalog.json.gz"), gzip)
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta))
  return { dir, meta }
}

export const tempDir = () => mkdtempSync(join(tmpdir(), "tenuvault-catalog-"))
