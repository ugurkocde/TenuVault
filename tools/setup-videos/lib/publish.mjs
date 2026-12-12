import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { allowsVerticalCut } from "./contract.mjs"
import { sha256File } from "./timeline-editor.mjs"

/** @import { AspectRatio, ScenarioSpec } from "../types.ts" */
/** @import { put } from "@vercel/blob" */

const assetKinds = /** @type {const} */ ([
  ["mp4", ".mp4", "video/mp4", true],
  ["poster", "-poster.png", "image/png", true],
  ["vtt", ".vtt", "text/vtt", true],
  ["transcript", "-transcript.md", "text/markdown", true],
  ["webm", ".webm", "video/webm", false],
  ["srt", ".srt", "application/x-subrip", false],
  ["chapters", "-chapters.txt", "text/plain", false],
])

/** @typedef {{ kind: typeof assetKinds[number][0], name: string, file: string, contentType: string, sha256: string, bytes: number }} Asset */
/** @typedef {Asset & { pathname: string }} PlannedAsset */
/** @typedef {{ url: string, sha256: string, bytes: number }} PublishedAsset */
/** @typedef {{ title: string, slug: string, publishedAt: string, bundleSha256: string, disclosureBadge?: string, disclosureLine?: string, transcriptMarkdown: string }} EntryMetadata */
/** @typedef {EntryMetadata & { assets: Record<string, PublishedAsset> }} VideoEntry */
/** @typedef {{ version: 1, videos: Record<string, Partial<Record<AspectRatio, VideoEntry>>> }} Manifest */
/** @typedef {{ head: (pathname: string) => Promise<{ url: string, size: number } | undefined>,
 * put: (pathname: string, stream: ReturnType<typeof createReadStream>, options: Parameters<typeof put>[2]) => Promise<{ url: string }>,
 * fetch: typeof fetch }} Storage */

/** @param {ScenarioSpec} spec @param {AspectRatio} aspect */
export function assertPublishableAspect(spec, aspect) {
  if (aspect === "9:16" && (spec.verticalCut?.internalOnly || !allowsVerticalCut(spec.id, spec.mode, spec.verticalCut?.internalOnly))) {
    throw new Error(`${spec.id} 9:16 cannot be published. Only public flagship vertical cuts are eligible.`)
  }
}

/** @param {unknown} error @param {string} code */
function hasCode(error, code) {
  return error instanceof Error && "code" in error && error.code === code
}

/** @param {string} value */
function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

/** @param {string} dir @param {ScenarioSpec} spec @param {AspectRatio} aspect @param {string} [baseName] */
export async function planBundle(dir, spec, aspect, baseName = spec.slug + (aspect === "9:16" ? "-vertical" : "")) {
  assertPublishableAspect(spec, aspect)
  if (!/^[\w.-]+$/.test(baseName)) throw new Error("--base-name must be a file name using letters, numbers, dots, underscores or hyphens.")

  /** @type {Asset[]} */
  const assets = []
  let transcriptMarkdown = ""
  for (const [kind, suffix, contentType, required] of assetKinds) {
    const name = baseName + suffix
    const file = join(dir, name)
    const details = await stat(file).catch(error => {
      if (!hasCode(error, "ENOENT")) throw error
      if (required) throw new Error("Missing required export: " + file)
    })
    if (!details) continue
    if (!details.isFile()) throw new Error("Expected an export file: " + file)
    const transcript = kind === "transcript" ? await readFile(file) : undefined
    if (transcript) transcriptMarkdown = transcript.toString("utf8")
    assets.push({
      kind, name, file, contentType,
      sha256: transcript ? createHash("sha256").update(transcript).digest("hex") : await sha256File(file),
      bytes: transcript?.length ?? details.size,
    })
  }
  const bundleSha256 = sha256(assets.map(asset => `${asset.name}:${asset.sha256}`).sort().join("\n"))
  const prefix = `feature-videos/${spec.slug}/${aspect.replace(":", "x")}/${bundleSha256.slice(0, 16)}`
  return {
    assets: assets.map(asset => ({ ...asset, pathname: `${prefix}/${asset.name}` })),
    entry: {
      title: spec.title,
      slug: spec.slug,
      publishedAt: new Date().toISOString(),
      bundleSha256,
      ...(spec.disclosure && {
        disclosureBadge: spec.disclosure.badgeText,
        disclosureLine: spec.disclosure.transcriptLine,
      }),
      transcriptMarkdown,
    },
  }
}

/** @param {PlannedAsset} asset @param {Storage} storage */
export async function uploadAsset(asset, storage) {
  const existing = await storage.head(asset.pathname)
  if (existing) {
    if (existing.size !== asset.bytes) throw new Error("Existing Blob size differs: " + asset.pathname)
    return existing.url
  }
  const stream = createReadStream(asset.file)
  try {
    const { url } = await storage.put(asset.pathname, stream, {
      access: "public", addRandomSuffix: false, allowOverwrite: false,
      cacheControlMaxAge: 31536000, contentType: asset.contentType,
    })
    return url
  } finally {
    stream.destroy()
  }
}

/** @param {PlannedAsset} asset @param {string} url @param {typeof fetch} fetchAsset */
async function verifyAsset(asset, url, fetchAsset) {
  if (new URL(url).protocol !== "https:") throw new Error("Expected a public HTTPS URL for " + asset.pathname)
  const response = await fetchAsset(url)
  if (!response.ok || !response.body) throw new Error(`Could not verify ${asset.pathname} (HTTP ${response.status})`)
  const hash = createHash("sha256")
  for await (const chunk of response.body) hash.update(chunk)
  if (hash.digest("hex") !== asset.sha256) throw new Error("Public asset SHA-256 mismatch: " + asset.pathname)
}

/** @param {Manifest} manifest @param {string} id @param {AspectRatio} aspect @param {VideoEntry} entry @returns {Manifest} */
export function mergeManifest(manifest, id, aspect, entry) {
  return { ...manifest, videos: { ...manifest.videos, [id]: { ...manifest.videos[id], [aspect]: entry } } }
}

/** @param {string} file @returns {Promise<Manifest>} */
async function readManifest(file) {
  const source = await readFile(file, "utf8").catch(error => {
    if (!hasCode(error, "ENOENT")) throw error
    return '{"version":1,"videos":{}}'
  })
  const manifest = JSON.parse(source)
  if (manifest?.version !== 1 || !manifest.videos || typeof manifest.videos !== "object" || Array.isArray(manifest.videos)) {
    throw new Error("Invalid feature video manifest: " + file)
  }
  return manifest
}

/** @param {string} file @param {string} id @param {AspectRatio} aspect @param {VideoEntry} entry */
async function updateManifest(file, id, aspect, entry) {
  const lock = file + ".lock"
  await mkdir(lock).catch(error => {
    if (!hasCode(error, "EEXIST")) throw error
    throw new Error("Feature video manifest is locked: " + lock)
  })
  try {
    const manifest = await readManifest(file)
    const previous = manifest.videos[id]?.[aspect]
    if (previous && isDeepStrictEqual(previous, { ...entry, publishedAt: previous.publishedAt })) return

    const tempDir = await mkdtemp(join(dirname(file), ".feature-videos-"))
    try {
      const temp = join(tempDir, basename(file))
      await writeFile(temp, JSON.stringify(mergeManifest(manifest, id, aspect, entry), null, 2) + "\n")
      await rename(temp, file)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  } finally {
    await rmdir(lock)
  }
}

/** @param {Awaited<ReturnType<typeof planBundle>>} bundle @param {Storage} storage
 * @param {string} manifestPath @param {string} id @param {AspectRatio} aspect */
export async function publishBundle(bundle, storage, manifestPath, id, aspect) {
  const uploaded = []
  for (const asset of bundle.assets) uploaded.push({ asset, url: await uploadAsset(asset, storage) })

  /** @type {Record<string, PublishedAsset>} */
  const assets = {}
  for (const { asset, url } of uploaded) {
    await verifyAsset(asset, url, storage.fetch)
    if (asset.kind !== "transcript") assets[asset.kind] = { url, sha256: asset.sha256, bytes: asset.bytes }
  }
  await updateManifest(manifestPath, id, aspect, { ...bundle.entry, assets })
}
