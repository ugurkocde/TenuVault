#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { parseArgs } from "node:util"
import { assertValidScenarioContract } from "./lib/contract.mjs"
import { captureFixtureScenario, findVideoTools, repoRoot } from "./lib/electron-host.mjs"
import { ingestWindowsCapture, windowsCapturePreflight } from "./lib/recorder-win.mjs"
import { buildEditTimeline, renderTimeline } from "./lib/timeline-editor.mjs"
import { resolvePinnedFonts } from "./lib/theme-tokens.mjs"
import { verifyMediaToolchain } from "./lib/toolchain.mjs"
import { verifyExport } from "./lib/verify-export.mjs"
import { checkFv01PrivateParity } from "./scenarios/fv-01-azure-storage.mjs"
import { findScenarioEntry, getExecutableScenario, listScenarios, SCENARIO_REGISTRY } from "./scenarios/registry.mjs"

/** @import { AspectRatio, CaptureManifest, ScenarioSpec } from "./types.ts" */

const commands = {
  list: {},
  validate: {},
  record: { out: { type: "string" } },
  "preflight-win": { sidecar: { type: "string" } },
  ingest: { raw: { type: "string" }, sidecar: { type: "string" }, out: { type: "string" }, aspect: { type: "string" } },
  edit: { manifest: { type: "string" }, out: { type: "string" }, aspect: { type: "string" }, "base-name": { type: "string" } },
  "cut-vertical": { manifest: { type: "string" }, out: { type: "string" }, "base-name": { type: "string" } },
  verify: {
    dir: { type: "string" }, aspect: { type: "string" }, "base-name": { type: "string" }, manifest: { type: "string" },
    "desktop-still": { type: "string" }, "mobile-still": { type: "string" },
    "desktop-cues-dir": { type: "string" }, "mobile-cues-dir": { type: "string" }, "skip-embed": { type: "boolean" },
  },
  "toolchain-check": { "enforce-pin": { type: "boolean" } },
  "parity-fv01": { dir: { type: "string" } },
}
const help = `Usage: node tools/setup-videos/cli.mjs <command>

  list
  validate [scenarioId]
  record <scenarioId> --out <dir>
  preflight-win [--sidecar <json>]
  ingest <scenarioId> --raw <file> --sidecar <json> --out <dir> [--aspect 16:9|9:16]
  edit <scenarioId> --manifest <path> --out <dir> [--aspect 16:9|9:16] [--base-name <name>]
  cut-vertical <scenarioId> --manifest <path> --out <dir> [--base-name <name>]
  verify <scenarioId> --dir <outputDir> --manifest <path> [--aspect 16:9|9:16] [--base-name <name>]
      [--desktop-still <path>] [--mobile-still <path>]
      [--desktop-cues-dir <dir>] [--mobile-cues-dir <dir>] [--skip-embed]
  toolchain-check [--enforce-pin]
  parity-fv01 [--dir <dir>]

Keep the recording directory outside the publishable export directory.`

/** @param {string} id */
function findScenario(id) {
  const spec = findScenarioEntry(id)?.spec
  if (!spec) throw new Error("Unknown scenario " + id)
  return spec
}

/** @param {string | undefined} value @param {string} option */
function required(value, option) {
  if (!value?.trim()) throw new Error("Missing " + option)
  return value
}

/** @param {ScenarioSpec} spec @param {AspectRatio} aspectRatio */
function defaultBaseName(spec, aspectRatio) {
  return spec.slug + (aspectRatio === "9:16" ? "-vertical" : "")
}

/** @param {string | undefined} value @returns {AspectRatio} */
function parseAspect(value) {
  const aspect = value ?? "16:9"
  if (aspect !== "16:9" && aspect !== "9:16") throw new Error("Expected --aspect 16:9 or 9:16.")
  return aspect
}

/** @param {ScenarioSpec} spec @param {string} manifestPath @param {string} outputDir @param {AspectRatio} aspectRatio @param {string} [name] */
async function edit(spec, manifestPath, outputDir, aspectRatio, name) {
  const controller = new AbortController()
  const interrupt = () => controller.abort(new Error("Edit interrupted."))
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  try {
    const manifest = /** @type {CaptureManifest} */ (JSON.parse(await readFile(manifestPath, { encoding: "utf8", signal: controller.signal })))
    const timeline = buildEditTimeline(spec, manifest, { aspectRatio, repoRoot })
    const baseName = name ?? defaultBaseName(spec, aspectRatio)
    const result = await renderTimeline(timeline, {
      sourceVideoPath: resolve(dirname(manifestPath), required(manifest.sourceVideo, "manifest sourceVideo")),
      outputDir, baseName, extractCutBoundaries: true, abortSignal: controller.signal,
    })
    console.log(`${spec.id} ${aspectRatio} exported ${result.totalFrames} frames. ${resolve(outputDir, baseName + ".mp4")}`)
  } finally {
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}

/** @param {string[]} args */
async function main(args) {
  const [command, ...tail] = args
  if (!command || command === "--help" || command === "-h" || tail.includes("--help") || tail.includes("-h")) {
    console.log(help)
    return
  }
  if (!Object.hasOwn(commands, command)) throw new Error("Unknown command " + command + ". Use --help.")
  const key = /** @type {keyof typeof commands} */ (command)
  const options = /** @type {Record<string, { type: "string" | "boolean" }>} */ (commands[key])
  const { positionals, values: flags } = parseArgs({ args: tail, options, allowPositionals: true })
  /** @param {string} name */
  const value = name => typeof flags[name] === "string" ? flags[name] : undefined
  const expectsId = ["record", "ingest", "edit", "cut-vertical", "verify"].includes(command)
  if (positionals.length > (expectsId || command === "validate" ? 1 : 0)) throw new Error("Unexpected positional arguments. Use --help.")
  const [id] = positionals
  switch (command) {
    case "list":
      for (const { spec, docsSurface } of SCENARIO_REGISTRY) console.log(`${spec.id}  ${spec.title}  (${spec.mode})  ${docsSurface}`)
      break
    case "validate":
      for (const item of id ? [findScenario(id)] : listScenarios()) {
        assertValidScenarioContract(item, { repoRoot })
        console.log(item.id + " valid")
      }
      break
    case "record": {
      const { spec, loadFixture, runSteps } = getExecutableScenario(required(id, "scenarioId"))
      const result = await captureFixtureScenario({
        spec, fixture: loadFixture(), runSteps, outputDir: required(value("out"), "--out"),
      })
      console.log(`${spec.id} captured ${result.manifest.totalFrames} frames. ${result.manifestPath}`)
      break
    }
    case "preflight-win": {
      const sidecarPath = value("sidecar")
      const sidecar = sidecarPath ? JSON.parse((await readFile(sidecarPath, "utf8")).replace(/^\uFEFF/, "")) : undefined
      const spec = findScenario("FV-09")
      const markers = /** @type {Array<{ stepId?: unknown, redactionRegions?: unknown } | null>} */ (
        Array.isArray(sidecar?.markers) ? sidecar.markers : []
      )
      const redactionRegions = spec.steps.flatMap(({ id }) => {
        const matches = markers.filter(marker => marker?.stepId === id)
        const regions = matches[0]?.redactionRegions
        return matches.length === 1 && Array.isArray(regions) && regions.length ? regions : [null]
      })
      const report = await windowsCapturePreflight({ region: sidecar?.capture?.region, redactionRegions })
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) process.exitCode = 1
      break
    }
    case "ingest": {
      const entry = findScenarioEntry(required(id, "scenarioId"))
      if (!entry?.windowsIngestOnly) throw new Error("Windows ingest is supported only for FV-09.")
      const controller = new AbortController()
      const interrupt = () => controller.abort(new Error("Ingest interrupted."))
      process.on("SIGINT", interrupt)
      process.on("SIGTERM", interrupt)
      try {
        const result = await ingestWindowsCapture({
          rawPath: required(value("raw"), "--raw"), sidecarPath: required(value("sidecar"), "--sidecar"),
          outputDir: required(value("out"), "--out"), aspectRatio: parseAspect(value("aspect")), repoRoot,
          signal: controller.signal,
        })
        console.log(JSON.stringify(result, null, 2))
      } finally {
        process.off("SIGINT", interrupt)
        process.off("SIGTERM", interrupt)
      }
      break
    }
    case "edit":
    case "cut-vertical": {
      const aspect = command === "cut-vertical" ? "9:16" : parseAspect(value("aspect"))
      await edit(findScenario(required(id, "scenarioId")), required(value("manifest"), "--manifest"), required(value("out"), "--out"), aspect, value("base-name"))
      break
    }
    case "verify": {
      const scenario = findScenario(required(id, "scenarioId"))
      const aspectRatio = parseAspect(value("aspect"))
      const report = await verifyExport({
        spec: scenario, outputDir: required(value("dir"), "--dir"), aspectRatio,
        baseName: value("base-name") ?? defaultBaseName(scenario, aspectRatio),
        captureManifestPath: required(value("manifest"), "--manifest"), desktopStillPath: value("desktop-still"),
        mobileStillPath: value("mobile-still"), desktopCuesDir: value("desktop-cues-dir"),
        mobileCuesDir: value("mobile-cues-dir"), verifyEmbed: flags["skip-embed"] !== true,
      })
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) process.exitCode = 1
      break
    }
    case "toolchain-check": {
      const { ffmpeg, ffprobe } = await findVideoTools()
      const fonts = resolvePinnedFonts()
      const enforcePin = flags["enforce-pin"] === true || process.env.TV_VIDEO_ENFORCE_TOOLCHAIN_PIN === "1"
      const report = await verifyMediaToolchain({ ffmpeg, ffprobe, fonts, enforcePin })
      console.log(JSON.stringify(report, null, 2))
      break
    }
    case "parity-fv01": {
      const { exportPresent } = await checkFv01PrivateParity({ videoDir: value("dir") })
      console.log(exportPresent ? "FV-01 parity passed: historical editor, MP4 format, and five companions."
        : "FV-01 historical editor intact. Private MP4 absent.")
      break
    }
  }
}

await main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
