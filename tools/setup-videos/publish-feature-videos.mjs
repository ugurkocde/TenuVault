#!/usr/bin/env node
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { BlobNotFoundError, head, put } from "@vercel/blob"
import { planBundle, publishBundle } from "./lib/publish.mjs"
import { findScenarioEntry } from "./scenarios/registry.mjs"

const usage = "Usage: node tools/setup-videos/publish-feature-videos.mjs <scenarioId> --dir <exportDir> [--aspect 16:9|9:16] [--base-name <name>] [--dry-run] [--manifest <path>]"

/** @param {string[]} args */
export async function publishFeatureVideos(args) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      aspect: { type: "string", default: "16:9" },
      "base-name": { type: "string" },
      "dry-run": { type: "boolean" },
      manifest: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(usage)
    return
  }
  const [id] = positionals
  if (positionals.length !== 1 || !values.dir) throw new Error(usage)
  const spec = findScenarioEntry(id)?.spec
  if (!spec) throw new Error("Unknown scenario " + id)
  const { aspect } = values
  if (aspect !== "16:9" && aspect !== "9:16") throw new Error("Expected --aspect 16:9 or 9:16.")
  if (!values["dry-run"] && !process.env.BLOB_READ_WRITE_TOKEN) {
    throw new Error("Set BLOB_READ_WRITE_TOKEN to publish feature videos.")
  }

  const manifestPath = values.manifest
    ? resolve(values.manifest)
    : resolve(import.meta.dirname, "../../docs-site/src/data/feature-videos.json")
  const bundle = await planBundle(values.dir, spec, aspect, values["base-name"])
  if (values["dry-run"]) {
    const uploads = bundle.assets.map(({ pathname, sha256, bytes }) => ({ pathname, sha256, bytes }))
    const assets = Object.fromEntries(bundle.assets.filter(asset => asset.kind !== "transcript")
      .map(({ kind, sha256, bytes }) => [kind, { url: null, sha256, bytes }]))
    console.log(JSON.stringify({ manifestPath, uploads, videos: { [id]: { [aspect]: { ...bundle.entry, assets } } } }, null, 2))
    return
  }

  await publishBundle(bundle, {
    async head(pathname) {
      try {
        return await head(pathname)
      } catch (error) {
        if (!(error instanceof BlobNotFoundError)) throw error
      }
    },
    put,
    fetch,
  }, manifestPath, id, aspect)
  console.log(`${id} ${aspect} verified. Manifest: ${manifestPath}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publishFeatureVideos(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
