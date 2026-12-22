/**
 * Publishes reviewed setup walkthrough videos to Vercel Blob and records them in the docs manifest.
 *
 *   node tools/setup-videos/publish.mjs describe <export dir> <scenario id> <docs file[#section]>
 *   node tools/setup-videos/publish.mjs publish <dir of export dirs> <manifest path>
 *
 * Normally run through local.mjs, which records in the Linux container and publishes from the host.
 * describe writes walkthrough.json into an export directory, taking the title from its landscape
 * timeline. A hand-made walkthrough.json works the same way.
 *
 * publish uploads each walkthrough's video, captions and poster under walkthroughs/<slug>/<hash>/,
 * where <hash> comes from the video bytes, so a published URL never changes and an existing object is
 * never overwritten: identical bytes pass (a re-run), different bytes fail. It then checks every
 * public URL and merges the entries into the manifest the docs site renders. Reads the store token
 * from BLOB_READ_WRITE_TOKEN.
 */

import { createHash } from "node:crypto"
import { createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"

// One year: a published walkthrough file never changes.
export const CACHE_MAX_AGE = 31_536_000
export const DESCRIPTOR = "walkthrough.json"
const CONTENT_TYPES = { video: "video/mp4", captions: "text/vtt", poster: "image/png" }
const EXTENSIONS = { video: ".mp4", captions: ".vtt", poster: ".png" }
const SLUG = /^[a-z0-9][a-z0-9-]*$/
const DOCS_FILE = /^src\/content\/docs\/[a-z0-9/_-]+\.mdx?$/
// A heading id on the page, as Astro generates it. Without one the video sits under the page title.
const DOCS_SECTION = /^[a-z0-9][a-z0-9-]*$/

export function validateDescriptor(value) {
  const fail = (reason) => { throw new Error(`Invalid ${DESCRIPTOR}${value?.id ? ` for ${value.id}` : ""}: ${reason}`) }
  if (!value || typeof value !== "object") fail("not an object")
  if (!/^FV-\d{2}$/.test(value.id ?? "")) fail("id must look like FV-04")
  if (!SLUG.test(value.slug ?? "")) fail("slug must be lowercase letters, digits and hyphens")
  if (typeof value.title !== "string" || !value.title.trim()) fail("title is missing")
  if (!DOCS_FILE.test(value.docsFile ?? "")) fail("docsFile must be a page under src/content/docs")
  if (value.docsSection !== undefined && !DOCS_SECTION.test(value.docsSection)) fail("docsSection must be a heading id such as conflicts-and-hygiene")
  if (!["16:9", "9:16"].includes(value.aspectRatio)) fail("aspectRatio must be 16:9 or 9:16")
  for (const key of ["disclosureBadge", "disclosureLine"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") fail(`${key} must be text`)
  }
  for (const key of ["video", "captions", "poster", "transcript"]) {
    const name = value.files?.[key]
    if (typeof name !== "string" || basename(name) !== name || name.startsWith(".")) fail(`files.${key} must be a file name in the same directory`)
    const extension = key === "transcript" ? ".md" : EXTENSIONS[key]
    if (!name.endsWith(extension)) fail(`files.${key} must end with ${extension}`)
  }
  return value
}

/**
 * Builds walkthrough.json for a landscape export written by `tools/setup-videos/cli.mjs edit`.
 * docsSurface is a docs page, optionally with #heading-id to place the video under that section.
 */
export function describeExport(dir, id, docsSurface) {
  const [docsFile, docsSection] = docsSurface.split("#")
  const timelines = readdirSync(dir).filter(name => name.endsWith("-timeline.json") && !name.endsWith("-vertical-timeline.json"))
  if (timelines.length !== 1) throw new Error(`${dir} must hold exactly one landscape timeline, found ${timelines.length}`)
  const slug = timelines[0].slice(0, -"-timeline.json".length)
  const timeline = JSON.parse(readFileSync(join(dir, timelines[0]), "utf8"))
  return validateDescriptor({
    id,
    slug,
    title: timeline.title,
    docsFile: docsFile.replace(/^docs-site\//, ""),
    ...(docsSection ? { docsSection } : {}),
    aspectRatio: "16:9",
    ...(timeline.disclosure ? { disclosureBadge: timeline.disclosure.badgeText, disclosureLine: timeline.disclosure.transcriptLine } : {}),
    files: { video: `${slug}.mp4`, captions: `${slug}.vtt`, poster: `${slug}-poster.png`, transcript: `${slug}-transcript.md` },
  })
}

async function sha256(stream) {
  const hash = createHash("sha256")
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest("hex")
}

export const sha256File = (path) => sha256(createReadStream(path))

// Fetches a public URL the way a browser on the docs site will: it must answer 200 without
// redirects, with the expected content type and a CORS header so <track> and the video load.
export async function publicCheck(fetchImpl, url, contentType) {
  const res = await fetchImpl(url, { redirect: "manual", headers: { "cache-control": "no-cache", origin: "https://docs.tenuvault.com" } })
  if (res.status !== 200 || res.redirected) {
    await res.body?.cancel()
    throw new Error(`${url} answered HTTP ${res.status}, expected 200 without redirects`)
  }
  const served = res.headers.get("content-type") ?? ""
  const cors = res.headers.get("access-control-allow-origin")
  if (!served.startsWith(contentType)) {
    await res.body?.cancel()
    throw new Error(`${url} is served as ${served || "no content type"}, expected ${contentType}`)
  }
  if (cors !== "*" && cors !== "https://docs.tenuvault.com") {
    await res.body?.cancel()
    throw new Error(`${url} has no CORS header for the docs site, so captions would not load`)
  }
  return sha256(res.body)
}

export function blobFiles(descriptor, dir, videoSha256) {
  const folder = `walkthroughs/${descriptor.slug}/${videoSha256.slice(0, 16)}`
  return ["video", "captions", "poster"].map(key => ({
    key,
    path: join(dir, descriptor.files[key]),
    pathname: `${folder}/${descriptor.slug}${key === "poster" ? "-poster" : ""}${EXTENSIONS[key]}`,
    contentType: CONTENT_TYPES[key],
  }))
}

/**
 * Uploads one walkthrough unless its objects exist and checks every public URL. `blob` provides
 * head(pathname), which resolves to null when the object does not exist, and put(pathname, path, contentType).
 * Returns the manifest entry.
 */
export async function publishWalkthrough({ dir, blob, fetchImpl, now = new Date(), log = console.log }) {
  const descriptor = validateDescriptor(JSON.parse(readFileSync(join(dir, DESCRIPTOR), "utf8")))
  for (const name of Object.values(descriptor.files)) {
    if (!existsSync(join(dir, name))) throw new Error(`${descriptor.id} is missing ${name}`)
  }
  const videoSha256 = await sha256File(join(dir, descriptor.files.video))
  const files = blobFiles(descriptor, dir, videoSha256)
  const urls = {}
  for (const file of files) {
    file.sha256 = await sha256File(file.path)
    const existing = await blob.head(file.pathname)
    let url
    if (existing) {
      const stored = await publicCheck(fetchImpl, existing.url, file.contentType)
      if (stored !== file.sha256) {
        throw new Error(`${existing.url} already exists with SHA-256 ${stored}, not ${file.sha256}. Published URLs never change, so it is not overwritten.`)
      }
      log(`${file.pathname} already holds this file.`)
      url = existing.url
    } else {
      url = (await blob.put(file.pathname, file.path, file.contentType)).url
      log(`Uploaded ${file.pathname}.`)
    }
    if (new URL(url).pathname !== `/${file.pathname}`) throw new Error(`${file.pathname} was stored as ${url}`)
    urls[file.key] = url
  }
  for (const file of files) {
    const served = await publicCheck(fetchImpl, urls[file.key], file.contentType)
    if (served !== file.sha256) throw new Error(`${urls[file.key]} serves SHA-256 ${served}, not ${file.sha256}`)
    log(`Verified ${urls[file.key]}: HTTP 200, ${file.contentType}, CORS, SHA-256 ${served}.`)
  }
  return {
    id: descriptor.id,
    title: descriptor.title,
    docsFile: descriptor.docsFile,
    ...(descriptor.docsSection ? { docsSection: descriptor.docsSection } : {}),
    aspectRatio: descriptor.aspectRatio,
    videoUrl: urls.video,
    posterUrl: urls.poster,
    captionsUrl: urls.captions,
    transcriptMarkdown: readFileSync(join(dir, descriptor.files.transcript), "utf8"),
    ...(descriptor.disclosureBadge ? { disclosureBadge: descriptor.disclosureBadge } : {}),
    ...(descriptor.disclosureLine ? { disclosureLine: descriptor.disclosureLine } : {}),
    videoSha256,
    publishedAt: now.toISOString(),
  }
}

export const docsTarget = (item) => item.docsSection ? `${item.docsFile}#${item.docsSection}` : item.docsFile

/**
 * Replaces entries with the same id, keeps the rest and refuses two videos for one place: a page holds
 * one walkthrough under its title and one under each section heading.
 */
export function mergeManifest(manifest, entries) {
  const walkthroughs = [...(manifest?.walkthroughs ?? []).filter(item => !entries.some(entry => entry.id === item.id)), ...entries]
    .sort((a, b) => a.id.localeCompare(b.id))
  const places = new Map()
  for (const item of walkthroughs) {
    const place = docsTarget(item)
    if (places.has(place)) throw new Error(`${item.id} and ${places.get(place)} both target ${place}. A page holds one walkthrough under its title and one per section.`)
    places.set(place, item.id)
  }
  return { version: 1, walkthroughs }
}

/** Export directories under root. A single downloaded artifact lands in root itself. */
export function walkthroughDirs(root) {
  if (existsSync(join(root, DESCRIPTOR))) return [root]
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, DESCRIPTOR)))
    .map(entry => join(root, entry.name)).sort()
}

/** The Vercel Blob calls publishWalkthrough needs, bound to the store token. */
export async function blobClient(token) {
  const { head, put, BlobNotFoundError } = await import("@vercel/blob")
  return {
    head: (pathname) => head(pathname, { token }).catch((error) => {
      if (error instanceof BlobNotFoundError) return null
      throw error
    }),
    put: (pathname, path, contentType) => put(pathname, createReadStream(path), {
      token,
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType,
      cacheControlMaxAge: CACHE_MAX_AGE,
      multipart: true,
    }),
  }
}

export function summary(entries) {
  return ["## Published walkthrough videos", "", ...entries.map(entry => `- ${entry.id} ${entry.title} on \`${docsTarget(entry)}\`: ${entry.videoUrl}`), ""].join("\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2)
  if (command === "describe") {
    const [dir, id, docsSurface] = args
    if (!dir || !id || !docsSurface) throw new Error("Usage: publish.mjs describe <export dir> <scenario id> <docs file[#section]>")
    writeFileSync(join(dir, DESCRIPTOR), JSON.stringify(describeExport(dir, id, docsSurface), null, 2) + "\n")
  } else if (command === "publish") {
    const [root, manifestPath] = args
    if (!root || !manifestPath) throw new Error("Usage: publish.mjs publish <dir of export dirs> <manifest path>")
    const token = process.env.BLOB_READ_WRITE_TOKEN
    if (!token) throw new Error("Publishing needs the tenuvault-docs-videos store token in BLOB_READ_WRITE_TOKEN")
    const blob = await blobClient(token)
    const dirs = walkthroughDirs(root)
    if (!dirs.length) throw new Error(`No ${DESCRIPTOR} found under ${root}`)
    const entries = []
    for (const dir of dirs) entries.push(await publishWalkthrough({ dir, blob, fetchImpl: fetch }))
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : undefined
    writeFileSync(manifestPath, JSON.stringify(mergeManifest(manifest, entries), null, 2) + "\n")
    console.log(summary(entries))
  } else {
    throw new Error("Usage: publish.mjs describe|publish …")
  }
}
