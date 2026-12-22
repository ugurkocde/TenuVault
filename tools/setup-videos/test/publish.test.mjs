import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { describeExport, mergeManifest, publishWalkthrough, validateDescriptor, walkthroughDirs } from "../publish.mjs"

const sha = (text) => createHash("sha256").update(text).digest("hex")

function exportDir({ disclosure = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "docs-videos-"))
  const timeline = { title: "Run a manual backup", ...(disclosure ? { disclosure: { badgeText: "Desktop demo", transcriptLine: "Uses demo data." } } : {}) }
  writeFileSync(join(dir, "manual-backup-timeline.json"), JSON.stringify(timeline))
  writeFileSync(join(dir, "manual-backup-vertical-timeline.json"), JSON.stringify({ title: "vertical" }))
  writeFileSync(join(dir, "manual-backup.mp4"), "video bytes")
  writeFileSync(join(dir, "manual-backup.vtt"), "WEBVTT\n")
  writeFileSync(join(dir, "manual-backup-poster.png"), "poster bytes")
  writeFileSync(join(dir, "manual-backup-transcript.md"), "# Run a manual backup\n\n**0:00.000** Open Backup.\n")
  return dir
}

// A fake store whose public URLs serve what was uploaded, with the headers Vercel Blob sends.
function fakeStore(initial = {}) {
  const objects = new Map(Object.entries(initial))
  const base = "https://store.public.blob.vercel-storage.com"
  return {
    objects,
    blob: {
      head: async (pathname) => objects.has(pathname) ? { url: `${base}/${pathname}` } : null,
      put: async (pathname, path, contentType) => {
        objects.set(pathname, { body: readFileSync(path), contentType })
        return { url: `${base}/${pathname}` }
      },
    },
    fetchImpl: async (url) => {
      const object = objects.get(new URL(url).pathname.slice(1))
      if (!object) return new Response("missing", { status: 404 })
      return new Response(object.body, { status: 200, headers: { "content-type": object.contentType, "access-control-allow-origin": "*" } })
    },
  }
}

test("describe reads the landscape timeline and maps the docs page", () => {
  const dir = exportDir()
  const descriptor = describeExport(dir, "FV-04", "docs-site/src/content/docs/backups/index.md")
  assert.equal(descriptor.slug, "manual-backup")
  assert.equal(descriptor.title, "Run a manual backup")
  assert.equal(descriptor.docsFile, "src/content/docs/backups/index.md")
  assert.equal(descriptor.disclosureBadge, "Desktop demo")
  assert.deepEqual(descriptor.files, { video: "manual-backup.mp4", captions: "manual-backup.vtt", poster: "manual-backup-poster.png", transcript: "manual-backup-transcript.md" })
  assert.equal(descriptor.docsSection, undefined)
  assert.equal(describeExport(exportDir({ disclosure: false }), "FV-04", "docs-site/src/content/docs/backups/index.md").disclosureBadge, undefined)
})

test("describe maps a #heading suffix to the section the video sits under", () => {
  const descriptor = describeExport(exportDir(), "FV-30", "docs-site/src/content/docs/governance.md#conflicts-and-hygiene")
  assert.equal(descriptor.docsFile, "src/content/docs/governance.md")
  assert.equal(descriptor.docsSection, "conflicts-and-hygiene")
  assert.throws(() => validateDescriptor({ ...descriptor, docsSection: "Conflicts and hygiene" }), /docsSection/)
})

test("descriptors reject paths outside the export and pages outside the docs", () => {
  const valid = describeExport(exportDir(), "FV-04", "src/content/docs/backups/index.md")
  assert.throws(() => validateDescriptor({ ...valid, files: { ...valid.files, video: "../secret.mp4" } }), /files.video/)
  assert.throws(() => validateDescriptor({ ...valid, docsFile: "../../README.md" }), /docsFile/)
  assert.throws(() => validateDescriptor({ ...valid, id: "fv4" }), /id/)
})

test("publish uploads to a hash-versioned path, verifies the public files and builds the entry", async () => {
  const dir = exportDir()
  writeFileSync(join(dir, "walkthrough.json"), JSON.stringify(describeExport(dir, "FV-04", "src/content/docs/backups/index.md")))
  const store = fakeStore()
  const entry = await publishWalkthrough({ dir, ...store, now: new Date("2026-12-13T00:00:00Z"), log: () => {} })
  const folder = `walkthroughs/manual-backup/${sha("video bytes").slice(0, 16)}`
  assert.deepEqual([...store.objects.keys()].sort(), [`${folder}/manual-backup-poster.png`, `${folder}/manual-backup.mp4`, `${folder}/manual-backup.vtt`])
  assert.equal(store.objects.get(`${folder}/manual-backup.vtt`).contentType, "text/vtt")
  assert.equal(entry.videoUrl, `https://store.public.blob.vercel-storage.com/${folder}/manual-backup.mp4`)
  assert.equal(entry.transcriptMarkdown, "# Run a manual backup\n\n**0:00.000** Open Backup.\n")
  assert.equal(entry.disclosureLine, "Uses demo data.")
  assert.equal(entry.publishedAt, "2026-12-13T00:00:00.000Z")

  // A re-run with identical bytes passes without uploading again.
  let puts = 0
  const put = store.blob.put
  store.blob.put = async (...args) => { puts++; return put(...args) }
  await publishWalkthrough({ dir, ...store, log: () => {} })
  assert.equal(puts, 0)
})

test("publish never overwrites a published file with different bytes", async () => {
  const dir = exportDir()
  writeFileSync(join(dir, "walkthrough.json"), JSON.stringify(describeExport(dir, "FV-04", "src/content/docs/backups/index.md")))
  const folder = `walkthroughs/manual-backup/${sha("video bytes").slice(0, 16)}`
  const store = fakeStore({ [`${folder}/manual-backup.vtt`]: { body: Buffer.from("WEBVTT\n\nchanged"), contentType: "text/vtt" } })
  await assert.rejects(publishWalkthrough({ dir, ...store, log: () => {} }), /never change/)
})

test("publish fails when the store would break captions", async () => {
  const dir = exportDir()
  writeFileSync(join(dir, "walkthrough.json"), JSON.stringify(describeExport(dir, "FV-04", "src/content/docs/backups/index.md")))
  const store = fakeStore()
  const fetchImpl = store.fetchImpl
  store.fetchImpl = async (url) => {
    const res = await fetchImpl(url)
    return new Response(res.body, { status: 200, headers: { "content-type": res.headers.get("content-type") } })
  }
  await assert.rejects(publishWalkthrough({ dir, ...store, log: () => {} }), /CORS/)
})

test("the manifest replaces entries by id and keeps one walkthrough per place", () => {
  const entry = (id, docsFile, title = id, docsSection) => ({ id, docsFile, title, ...(docsSection ? { docsSection } : {}) })
  const merged = mergeManifest({ version: 1, walkthroughs: [entry("FV-05", "src/content/docs/b.md"), entry("FV-04", "src/content/docs/a.md", "old")] }, [entry("FV-04", "src/content/docs/a.md", "new")])
  assert.deepEqual(merged.walkthroughs.map(item => `${item.id} ${item.title}`), ["FV-04 new", "FV-05 FV-05"])
  assert.throws(() => mergeManifest(merged, [entry("FV-08", "src/content/docs/a.md")]), /one walkthrough/)
  // Sections of a page each hold their own walkthrough, next to the one under the title.
  const sections = mergeManifest(merged, [entry("FV-30", "src/content/docs/a.md", "x", "one"), entry("FV-31", "src/content/docs/a.md", "y", "two")])
  assert.equal(sections.walkthroughs.length, 4)
  assert.throws(() => mergeManifest(sections, [entry("FV-32", "src/content/docs/a.md", "z", "one")]), /a\.md#one/)
  assert.deepEqual(mergeManifest(undefined, []), { version: 1, walkthroughs: [] })
})

test("publish finds one artifact unpacked into the root and several in subfolders", () => {
  const single = exportDir()
  writeFileSync(join(single, "walkthrough.json"), "{}")
  assert.deepEqual(walkthroughDirs(single), [single])
  const root = mkdtempSync(join(tmpdir(), "docs-videos-root-"))
  for (const name of ["walkthrough-FV-05", "walkthrough-FV-04", "review-FV-04"]) {
    mkdirSync(join(root, name))
    if (name.startsWith("walkthrough-")) writeFileSync(join(root, name, "walkthrough.json"), "{}")
  }
  assert.deepEqual(walkthroughDirs(root), [join(root, "walkthrough-FV-04"), join(root, "walkthrough-FV-05")])
})
