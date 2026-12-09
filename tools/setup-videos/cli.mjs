#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { parseArgs } from "node:util"
import { assertValidScenarioContract } from "./lib/contract.mjs"
import { captureFixtureScenario, repoRoot } from "./lib/electron-host.mjs"
import { buildEditTimeline, renderTimeline } from "./lib/timeline-editor.mjs"
import { extractVideoFrame, verifyExport, verifyPng, verifyStillMasks } from "./lib/verify-export.mjs"
import { checkFv01PrivateParity, scenario as fv01 } from "./scenarios/fv-01-azure-storage.mjs"
import { loadFixture, runFv04Steps, scenario as fv04 } from "./scenarios/fv-04-manual-backup.mjs"

/** @import { AspectRatio, CaptureManifest, ScenarioSpec } from "./types.ts" */

const commands = {
  list: {},
  validate: {},
  record: { out: { type: "string" } },
  edit: { manifest: { type: "string" }, out: { type: "string" }, aspect: { type: "string" }, "base-name": { type: "string" } },
  "cut-vertical": { manifest: { type: "string" }, out: { type: "string" }, "base-name": { type: "string" } },
  verify: {
    dir: { type: "string" }, aspect: { type: "string" }, "base-name": { type: "string" }, manifest: { type: "string" },
    "desktop-still": { type: "string" }, "mobile-still": { type: "string" }, "skip-embed": { type: "boolean" },
  },
  fv04: { out: { type: "string" } },
  "parity-fv01": { dir: { type: "string" } },
}
const scenarios = [fv01, fv04]
const help = `Usage: node tools/setup-videos/cli.mjs <command>

  list
  validate [scenarioId]
  record <scenarioId> --out <dir>
  edit <scenarioId> --manifest <path> --out <dir> [--aspect 16:9|9:16] [--base-name <name>]
  cut-vertical <scenarioId> --manifest <path> --out <dir> [--base-name <name>]
  verify <scenarioId> --dir <outputDir> [--aspect 16:9|9:16] [--base-name <name>] [--manifest <path>]
      [--desktop-still <path>] [--mobile-still <path>] [--skip-embed]
  fv04 --out <dir>
  parity-fv01 [--dir <dir>]

FV-01 uses its historical private export. FV-04 captures the offline desktop fixture.`

/** @param {string} id */
function findScenario(id) {
  const spec = scenarios.find(spec => spec.id === id.toUpperCase() || spec.slug === id)
  if (!spec) throw new Error("Unknown scenario " + id)
  return spec
}

/** @param {string | undefined} value @param {string} option */
function required(value, option) {
  if (!value) throw new Error("Missing " + option)
  return value
}

/** @param {ScenarioSpec} spec @param {string} outputDir */
async function record(spec, outputDir) {
  if (spec !== fv04) throw new Error("FV-01 is read-only. Use parity-fv01 to check its existing export.")
  const result = await captureFixtureScenario({ spec, fixture: loadFixture(), runSteps: runFv04Steps, outputDir })
  console.log(`${spec.id} captured ${result.manifest.totalFrames} frames. ${result.manifestPath}`)
  return result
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
  const manifest = /** @type {CaptureManifest} */ (JSON.parse(await readFile(manifestPath, "utf8")))
  const timeline = buildEditTimeline(spec, manifest, { aspectRatio, repoRoot })
  const baseName = name ?? defaultBaseName(spec, aspectRatio)
  const result = await renderTimeline(timeline, {
    sourceVideoPath: resolve(dirname(manifestPath), required(manifest.sourceVideo, "manifest sourceVideo")),
    outputDir, baseName, extractCutBoundaries: true,
  })
  const video = resolve(outputDir, baseName + ".mp4")
  console.log(`${spec.id} ${aspectRatio} exported ${result.totalFrames} frames. ${video}`)
  return { video, baseName, timeline }
}

/** @param {string} outputDir */
async function runFv04(outputDir) {
  const { manifestPath, manifest } = await record(fv04, resolve(outputDir, "capture"))
  const landscape = await edit(fv04, manifestPath, outputDir, "16:9")
  const vertical = await edit(fv04, manifestPath, outputDir, "9:16")
  const evidenceDir = resolve(outputDir, "evidence-stills")
  await mkdir(evidenceDir, { recursive: true })
  const desktopStillPath = resolve(evidenceDir, "04-desktop-embed.png")
  const mobileStillPath = resolve(evidenceDir, "05-mobile-embed.png")
  const scopeStepId = "open-run-backup-dialog"
  const scope = landscape.timeline.segments.find(segment => segment.kind === "step" && segment.stepId === scopeStepId)
  // The first focus observation follows the Custom click and the first visible service area.
  const custom = manifest.markers.find(marker => marker.stepId === scopeStepId && marker.type === "focus")
  if (scope?.kind !== "step" || !custom || custom.frame < scope.sourceStartFrame || custom.frame >= scope.sourceEndFrame) {
    throw new Error("Missing captured Custom scope state for FV-04 embed verification.")
  }
  const sampleTimeSeconds = (scope.startFrame + custom.frame - scope.sourceStartFrame + 0.5) / landscape.timeline.fps
  const verifyOptions = { spec: fv04, outputDir, captureManifestPath: manifestPath }
  const landscapeReport = await verifyExport({
    ...verifyOptions, baseName: landscape.baseName, aspectRatio: "16:9", verifyEmbed: true,
    desktopStillPath, mobileStillPath, sampleTimeSeconds,
  })
  const verticalReport = await verifyExport({ ...verifyOptions, baseName: vertical.baseName, aspectRatio: "9:16" })

  /** @type {Record<string, boolean>} */
  const evidence = {}
  /** @type {string[]} */
  const errors = [...landscapeReport.errors, ...verticalReport.errors]
  /** @param {string} name @param {() => Promise<void>} action */
  const review = async (name, action) => {
    try {
      await action()
      evidence[name] = true
    } catch (error) {
      evidence[name] = false
      errors.push(name + ": " + (error instanceof Error ? error.message : String(error)))
    }
  }
  await review("01-title.png", async () => {
    if (!landscapeReport.ok) throw new Error("Landscape export did not pass verification.")
    const path = resolve(evidenceDir, "01-title.png")
    await extractVideoFrame(landscape.video, Math.min(30, landscape.timeline.segments[0].endFrame - 1), path)
    await verifyPng(path, landscape.timeline)
  })
  await review("02-masked-frame.png", async () => {
    if (!landscapeReport.ok) throw new Error("Landscape export did not pass verification.")
    const step = landscape.timeline.segments.find(segment => segment.kind === "step" && segment.stepId === "open-backup-page")
    if (step?.kind !== "step" || !step.outputMasks.length) throw new Error("Masked UI evidence frame is missing.")
    const path = resolve(evidenceDir, "02-masked-frame.png")
    await extractVideoFrame(landscape.video, landscape.timeline.posterFrame, path)
    await verifyPng(path, landscape.timeline)
    await verifyStillMasks(path, step.outputMasks, "Backup page")
  })
  await review("03-vertical-9x16.png", async () => {
    if (!verticalReport.ok) throw new Error("Vertical export did not pass verification.")
    const step = vertical.timeline.segments.find(segment => segment.kind === "step" && segment.stepId === "open-run-backup-dialog")
    if (step?.kind !== "step" || !step.transform.crop) throw new Error("Vertical focus evidence frame is missing.")
    const path = resolve(evidenceDir, "03-vertical-9x16.png")
    await extractVideoFrame(vertical.video, Math.floor((step.startFrame + step.endFrame) / 2), path)
    await verifyPng(path, vertical.timeline)
    if (step.outputMasks.length) await verifyStillMasks(path, step.outputMasks, "Vertical dialog")
  })
  for (const [name, path] of /** @type {const} */ ([["desktop", desktopStillPath], ["mobile", mobileStillPath]])) {
    await review(name === "desktop" ? "04-desktop-embed.png" : "05-mobile-embed.png", async () => {
      const metrics = landscapeReport.embed?.[name]
      if (!metrics?.stillWidth || !metrics.stillHeight) throw new Error("Missing verified caption-on embed still.")
      await verifyPng(path, { width: metrics.stillWidth, height: metrics.stillHeight })
    })
  }
  const reportPath = resolve(outputDir, "verification-report.json")
  await writeFile(reportPath, JSON.stringify({
    ok: errors.length === 0, errors, landscape: landscapeReport, vertical: verticalReport, evidence,
  }, null, 2) + "\n")
  if (errors.length) throw new Error(errors.join("\n") + "\n" + reportPath)
  console.log("FV-04 exports and five evidence stills verified. " + reportPath)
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
  const expectsId = ["record", "edit", "cut-vertical", "verify"].includes(command)
  if (positionals.length > (expectsId || command === "validate" ? 1 : 0)) throw new Error("Unexpected positional arguments. Use --help.")
  const [id] = positionals
  const spec = expectsId || id ? findScenario(required(id, "scenarioId")) : undefined
  switch (command) {
    case "list":
      for (const item of scenarios) console.log(`${item.id}  ${item.title}  (${item.mode})`)
      break
    case "validate":
      for (const item of spec ? [spec] : scenarios) {
        assertValidScenarioContract(item, { repoRoot })
        console.log(item.id + " valid")
      }
      break
    case "record":
      await record(/** @type {ScenarioSpec} */ (spec), required(value("out"), "--out"))
      break
    case "edit":
    case "cut-vertical": {
      const aspect = command === "cut-vertical" ? "9:16" : parseAspect(value("aspect"))
      await edit(/** @type {ScenarioSpec} */ (spec), required(value("manifest"), "--manifest"), required(value("out"), "--out"), aspect, value("base-name"))
      break
    }
    case "verify": {
      const scenario = /** @type {ScenarioSpec} */ (spec)
      const aspectRatio = parseAspect(value("aspect"))
      const report = await verifyExport({
        spec: scenario, outputDir: required(value("dir"), "--dir"), aspectRatio,
        baseName: value("base-name") ?? defaultBaseName(scenario, aspectRatio),
        captureManifestPath: value("manifest"), desktopStillPath: value("desktop-still"),
        mobileStillPath: value("mobile-still"), verifyEmbed: flags["skip-embed"] !== true,
      })
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) process.exitCode = 1
      break
    }
    case "fv04":
      await runFv04(required(value("out"), "--out"))
      break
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
