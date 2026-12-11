import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { assertPublishableAspect, mergeManifest, planBundle, publishBundle, uploadAsset } from "../lib/publish.mjs"
import { findScenarioEntry } from "../scenarios/registry.mjs"

/** @import { TestContext } from "node:test" */

const flagship = findScenarioEntry("FV-04")?.spec
assert.ok(flagship)
const flagshipSlug = flagship.slug
const requiredSuffixes = [".mp4", "-poster.png", ".vtt", "-transcript.md"]

/** @param {TestContext} t */
async function exportDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "feature-video-test-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** @param {string} dir @param {string[]} suffixes @param {string} [baseName] */
async function writeExports(dir, suffixes, baseName = flagshipSlug) {
  for (const suffix of suffixes) await writeFile(join(dir, baseName + suffix), suffix)
}

/** @param {string} text */
function hash(text) {
  return createHash("sha256").update(text).digest("hex")
}

test("bundle hashes and pathnames depend on sorted asset names and hashes", async t => {
  const dir = await exportDir(t)
  const other = await exportDir(t)
  const suffixes = [...requiredSuffixes, ".webm", ".srt", "-chapters.txt"]
  await writeExports(dir, suffixes)
  await writeExports(other, suffixes.toReversed())
  const first = await planBundle(dir, flagship, "16:9")
  const second = await planBundle(other, flagship, "16:9")
  const bundleHash = hash(suffixes.map(suffix => flagship.slug + suffix + ":" + hash(suffix)).sort().join("\n"))
  assert.equal(first.entry.bundleSha256, bundleHash)
  assert.deepEqual(first.assets.map(asset => asset.pathname), second.assets.map(asset => asset.pathname))
  assert.equal(first.assets.length, suffixes.length)
  assert.equal(first.assets[0].pathname, `feature-videos/${flagship.slug}/16x9/${bundleHash.slice(0, 16)}/${flagship.slug}.mp4`)
  await writeFile(join(dir, flagship.slug + ".webm"), "updated webm")
  assert.notEqual((await planBundle(dir, flagship, "16:9")).entry.bundleSha256, bundleHash)
})

test("missing required export names the file", async t => {
  const dir = await exportDir(t)
  await writeExports(dir, requiredSuffixes.filter(suffix => suffix !== ".vtt"))
  await assert.rejects(planBundle(dir, flagship, "16:9"), /Missing required export: .*\.vtt/)
})

test("internal-only verticals cannot publish", () => {
  for (const id of ["FV-03", "FV-05", "FV-12", "FV-13", "FV-38", "FV-40"]) {
    const spec = findScenarioEntry(id)?.spec
    assert.ok(spec)
    assert.throws(() => assertPublishableAspect(spec, "9:16"), /cannot be published/)
    assert.doesNotThrow(() => assertPublishableAspect(spec, "16:9"))
  }
})

test("public flagship verticals use the vertical file name and path", async t => {
  const dir = await exportDir(t)
  const baseName = flagship.slug + "-vertical"
  await writeExports(dir, requiredSuffixes, baseName)
  const bundle = await planBundle(dir, flagship, "9:16")
  assert.match(bundle.assets[0].pathname, new RegExp(`/9x16/[a-f0-9]{16}/${baseName}\\.mp4$`))
})

test("manifest merge preserves other scenarios and aspect ratios", () => {
  const entry = {
    title: "Test", slug: "test", publishedAt: "2026-01-01", bundleSha256: "hash",
    transcriptMarkdown: "Test", assets: {},
  }
  const vertical = { ...entry, title: "Vertical" }
  const other = { ...entry, title: "Other" }
  const manifest = /** @type {const} */ ({ version: 1, videos: { "FV-04": { "9:16": vertical }, "FV-08": { "16:9": other } } })
  assert.deepEqual(mergeManifest(manifest, "FV-04", "16:9", entry), {
    version: 1,
    videos: { "FV-04": { "9:16": vertical, "16:9": entry }, "FV-08": { "16:9": other } },
  })
  assert.deepEqual(manifest.videos["FV-04"], { "9:16": vertical })
})

test("upload skips an existing Blob of the same size and refuses size conflicts", async t => {
  const dir = await exportDir(t)
  await writeExports(dir, requiredSuffixes)
  const { assets: [asset] } = await planBundle(dir, flagship, "16:9")
  const url = "https://example.invalid/" + asset.pathname
  let size = asset.bytes
  const storage = {
    head: t.mock.fn(async () => ({ url, size })),
    put: t.mock.fn(async () => ({ url })),
    fetch,
  }
  assert.equal(await uploadAsset(asset, storage), url)
  assert.deepEqual(storage.head.mock.calls[0].arguments, [asset.pathname])
  assert.equal(storage.put.mock.callCount(), 0)
  size++
  await assert.rejects(uploadAsset(asset, storage), /Existing Blob size differs/)
  assert.equal(storage.put.mock.callCount(), 0)
})

test("digest mismatch leaves the manifest untouched, including for the transcript", async t => {
  const dir = await exportDir(t)
  await writeExports(dir, requiredSuffixes)
  const manifestPath = join(dir, "manifest.json")
  const original = '{"version":1,"videos":{}}\n'
  await writeFile(manifestPath, original)
  const bundle = await planBundle(dir, flagship, "16:9")
  const storage = {
    head: async () => undefined,
    put: t.mock.fn(/** @type {import("../lib/publish.mjs").Storage["put"]} */ (async (pathname, stream) => {
      for await (const _chunk of stream) {
        // Consume the stream like the Blob client.
      }
      return { url: "https://example.invalid/" + pathname }
    })),
    fetch: /** @type {typeof fetch} */ (async input => {
      const url = String(input)
      const suffix = requiredSuffixes.find(value => url.endsWith(value))
      return new Response(suffix === "-transcript.md" ? "wrong content" : suffix)
    }),
  }
  await assert.rejects(publishBundle(bundle, storage, manifestPath, "FV-04", "16:9"), /SHA-256 mismatch: .*transcript\.md/)
  assert.equal(storage.put.mock.callCount(), requiredSuffixes.length)
  assert.equal(await readFile(manifestPath, "utf8"), original)

  storage.fetch = async input => new Response(requiredSuffixes.find(value => String(input).endsWith(value)))
  await publishBundle(bundle, storage, manifestPath, "FV-04", "16:9")
  const published = await readFile(manifestPath, "utf8")
  const entry = JSON.parse(published).videos["FV-04"]["16:9"]
  assert.equal(entry.transcriptMarkdown, "-transcript.md")
  assert.equal(entry.assets.mp4.sha256, hash(".mp4"))
  assert.equal(entry.disclosureLine, flagship.disclosure?.transcriptLine)

  await publishBundle({ ...bundle, entry: { ...bundle.entry, publishedAt: "different" } }, storage, manifestPath, "FV-04", "16:9")
  assert.equal(await readFile(manifestPath, "utf8"), published)
})
