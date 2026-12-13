import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { allowsVerticalCut, validateCaptureManifest, validateScenarioContract } from "../lib/contract.mjs"
import { MissingMandatoryMaskError, resolveMasksForCanvas, scanTextForLeaks, verifyMaskPixelsInPng } from "../lib/redaction.mjs"
import { getTheme } from "../lib/theme-tokens.mjs"
import { badgeFilters, badgeOverlap, buildEditTimeline, buildStep, buildStepSegments, cardFilters, clickFramingProblem, renderTimeline, sha256File, stepClicks, wrapTextLines } from "../lib/timeline-editor.mjs"

/** @import { CaptureManifest, ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
const spec = {
  id: "FV-04", slug: "policy-list", title: "Policy list", mode: "fixture", theme: "app-charcoal-coral",
  fixture: "policy-list", sourceAnchors: ["tools/setup-videos/lib/timeline-editor.mjs"], targetSeconds: [60, 120],
  intro: { eyebrow: "TenuVault", title: "Policy list: 100% complete", subtitleLines: ["Review parent (A), child [B] & C \\ D."], durationSeconds: 0.1 },
  outro: { eyebrow: "Next", title: "Review policy details", subtitleLines: [], durationSeconds: 0.1 },
  steps: [{
    id: "list", caption: "Review the policy list.", action: "open-policy-list", ready: { role: { role: "list" }, timeoutMs: 2000 },
    focus: { id: "policy-list", selector: "[role=list]", crop16x9: true, highlight: true },
    masks: [{ id: "identity", selector: ".identity", required: true, reason: "Identity redaction" }],
    resultProvenance: "fixture", holdSeconds: 0.1, stillName: "list-evidence",
  }],
  posterStep: "list", verticalCut: { enabled: true, targetSeconds: [20, 45], stepIds: ["list"] },
}

/** @returns {CaptureManifest} */
function captureManifest() {
  return {
    schemaVersion: 1, scenarioId: spec.id, mode: spec.mode, fps: 30, width: 1920, height: 1080,
    appBuild: {
      packageVersion: "1.0.0", gitCommit: "a".repeat(40), gitDirty: false,
      mainEntrySha256: "2".repeat(64), preloadEntrySha256: "3".repeat(64),
      rendererIndexSha256: "4".repeat(64), rendererAssetsSha256: "5".repeat(64),
    },
    sourceVideo: "source.mp4", sourceSha256: "1".repeat(64), totalFrames: 15,
    capturedAt: "2025-01-01T00:00:00Z", toolVersions: {},
    markers: [{ type: "ready", stepId: "list", frame: 5, timeSeconds: 5 / 30, readyOk: true, spinnerCount: 0 }],
    stepCaptures: [{
      stepId: "list", readyFrame: 5, endFrame: 12, readyVerified: true, spinnerCount: 0, resultProvenance: "fixture",
      focusRect: { x: 600, y: 200, width: 640, height: 420 },
      masks: [{
        id: "identity", selector: ".identity", required: true, reason: "Identity redaction",
        fill: "#161514", rect: { x: 750.25, y: 322.5, width: 100.5, height: 41 },
      }],
    }],
  }
}

test("scenario and capture gates require provenance, readiness and in-frame masks and forbid demo disclosures", () => {
  const valid = validateScenarioContract(spec)
  assert.equal(valid.ok, true, valid.errors.join("\n"))
  const internalVertical = { ...spec, id: "FV-03", verticalCut: { ...spec.verticalCut, internalOnly: true } }
  assert.equal(validateScenarioContract(internalVertical).ok, true)
  assert.match(validateScenarioContract({ ...internalVertical, id: "FV-18" }).errors.join("\n"), /eligible internal fixture/)
  assert.match(validateScenarioContract({ ...spec, id: "FV-03" }).errors.join("\n"), /eligible internal fixture/)
  assert.match(validateScenarioContract({ ...internalVertical, verticalCut: { ...internalVertical.verticalCut, internalOnly: "yes" } }).errors.join("\n"), /internalOnly must be a boolean/)
  assert.match(validateScenarioContract({ ...spec, mode: "live" }).errors.join("\n"), /fixture result in live mode/)
  assert.match(validateScenarioContract({ ...spec, id: "FV-06" }).errors.join("\n"), /live-required policy/)
  assert.match(validateScenarioContract({ ...spec, disclosure: { badgeText: "Desktop demo", transcriptLine: "Uses demo data." } }).errors.join("\n"), /no demo disclosure/)
  for (const text of ["Desktop demo walkthrough", "Start the simulated backup", "This is a simulation"]) {
    assert.match(validateScenarioContract({ ...spec, steps: [{ ...spec.steps[0], caption: text }] }).errors.join("\n"), /simulated or a desktop demo/, text)
  }
  assert.match(validateScenarioContract({ ...spec, outro: { ...spec.outro, subtitleLines: ["Simulated results"] } }).errors.join("\n"), /simulated or a desktop demo/)
  const capture = captureManifest()
  capture.stepCaptures[0].masks[0].rect.x = 1919
  assert.match(validateCaptureManifest(spec, capture).errors.join("\n"), /required mask/)
  assert.throws(() => resolveMasksForCanvas(capture.stepCaptures[0].masks, capture), MissingMandatoryMaskError)
  assert.equal(scanTextForLeaks("Contoso Demo, operator@contoso.example, 00000000-0000-0000-0000-000000000000").ok, true)
  assert.deepEqual(scanTextForLeaks("sig=secret Fabrikam Inc lab-vm client@example.org", { denylist: ["Fabrikam Inc"] }).findings.map(f => f.kind), [
    "email", "secret", "metadata",
  ])
})

test("internal vertical cuts are limited to listed fixture scenarios", () => {
  assert.equal(allowsVerticalCut("FV-04", "fixture", undefined), true)
  assert.equal(allowsVerticalCut("FV-40", "fixture", true), true)
  assert.equal(allowsVerticalCut("FV-40", "fixture", false), false)
  assert.equal(allowsVerticalCut("FV-40", "fixture", undefined), false)
  assert.equal(allowsVerticalCut("FV-40", "live", true), false)
  assert.equal(allowsVerticalCut("FV-18", "fixture", true), false)
})

test("capture manifests require complete build provenance", () => {
  const valid = captureManifest()
  assert.equal(validateCaptureManifest(spec, valid).ok, true)
  const { appBuild, ...missing } = valid
  for (const appBuildValue of [
    undefined,
    { ...appBuild, packageVersion: "" },
    { ...appBuild, gitCommit: "wrong" },
    { ...appBuild, gitDirty: "false" },
    { ...appBuild, rendererAssetsSha256: "g".repeat(64) },
  ]) {
    const malformed = appBuildValue === undefined ? missing : { ...missing, appBuild: appBuildValue }
    // Exercise untrusted JSON without weakening the type of the valid fixture.
    const result = validateCaptureManifest(spec, JSON.parse(JSON.stringify(malformed)))
    assert.equal(result.ok, false)
    assert.match(result.errors.join("\n"), /valid appBuild identity/)
  }
})

test("scenario validation and timeline editing reject holds over three seconds", () => {
  for (const field of ["holdSeconds", "verticalHoldSeconds"]) {
    const scenario = { ...spec, steps: [{ ...spec.steps[0], [field]: 4 }] }
    const result = validateScenarioContract(scenario)
    assert.equal(result.ok, false, field)
    const error = /maximum hold\/freeze limit of 3 seconds/
    assert.match(result.errors.join("\n"), error)
    assert.throws(() => buildEditTimeline(scenario, captureManifest(), {
      aspectRatio: field === "holdSeconds" ? "16:9" : "9:16",
    }), error)
  }
})

test("long card copy wraps at readable sizes in landscape and portrait", () => {
  assert.deepEqual(wrapTextLines("  Review   long\ncard copy  ", 12), ["Review long", "card copy"])
  assert.deepEqual(wrapTextLines("configuration", 6), ["config", "uratio", "n"])
  const theme = getTheme("app-charcoal-coral")
  assert.ok(!("readOnly" in theme))
  const card = {
    ...spec.intro,
    title: "Review the backup results and check which policy settings changed since the previous run",
    subtitleLines: ["Compare each changed setting with the previous backup and review any warnings before sharing the results with your team."],
  }
  for (const [width, height, minTitleSize, minSubtitleSize] of [[1920, 1080, 48, 26], [1080, 1920, 42, 24]]) {
    const filters = cardFilters(card, { width, height }, theme)
    /** @type {Array<[string, string, number]>} */
    const copyStyles = [
      [card.title, theme.textFfmpeg, minTitleSize],
      [card.subtitleLines[0], theme.mutedFfmpeg, minSubtitleSize],
    ]
    for (const [copy, color, minimum] of copyStyles) {
      const lines = filters.filter(filter => filter.endsWith(":fontcolor=" + color))
      assert.ok(lines.length > 1, `${width}×${height} should wrap: ${copy}`)
      const text = lines.map(filter => {
        const match = /:text='(.+)':expansion=none:.*:fontsize=(\d+):fontcolor=/.exec(filter)
        assert.ok(match, filter)
        assert.ok(Number(match[2]) >= minimum, filter)
        return match[1]
      })
      assert.equal(text.join(" "), copy)
    }
  }
})

test("both exports use the trimmed frame clock, paint the poster mask, and clean up interrupted exports", { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "tenuvault-video-test-"))
  try {
    const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg"
    const sourceVideoPath = join(root, "source.mp4")
    execFileSync(ffmpeg, [
      "-v", "error", "-f", "lavfi", "-i", "color=c=white:s=1920x1080:r=30",
      "-frames:v", "15", "-c:v", "libx264", "-threads", "2", sourceVideoPath,
    ])
    const capture = captureManifest()
    capture.sourceSha256 = await sha256File(sourceVideoPath)
    for (const aspectRatio of /** @type {const} */ (["16:9", "9:16"])) {
      const timeline = buildEditTimeline(spec, capture, { aspectRatio })
      const step = timeline.segments[1]
      assert.equal(step.kind, "step")
      assert.equal(step.sourceStartFrame, 5)
      assert.equal(step.holdFrames, 3)
      assert.equal(timeline.posterFrame, 8)
      assert.deepEqual(timeline.cutBoundaries, [{ beforeFrame: 2, afterFrame: 3 }, { beforeFrame: 12, afterFrame: 13 }])
      assert.equal(step.filters.some(filter => filter.includes(spec.steps[0].caption)), aspectRatio === "9:16")
      const outputDir = join(root, aspectRatio.replace(":", "-"))
      const options = { sourceVideoPath, outputDir, baseName: "policy", extractCutBoundaries: true }
      const result = await renderTimeline(timeline, options)
      assert.equal(result.totalFrames, 16)
      assert.match(await readFile(join(outputDir, "policy.vtt"), "utf8"), /00:00:00\.100 --> 00:00:00\.433/)
      assert.match(await readFile(join(outputDir, "policy-transcript.md"), "utf8"), /^# Policy list\n\n\*\*[\d:.]+\*\* Review the policy list\./)
      assert.deepEqual(await readdir(join(outputDir, "boundaries")), [
        "policy-cut-01-after.png", "policy-cut-01-before.png", "policy-cut-02-after.png", "policy-cut-02-before.png",
      ])
      const poster = join(outputDir, "policy-poster.png")
      const pixels = await verifyMaskPixelsInPng(ffmpeg, poster, step.outputMasks)
      assert.equal(pixels.ok, true, JSON.stringify(pixels))
      assert.equal((await verifyMaskPixelsInPng(ffmpeg, poster, [{ ...step.outputMasks[0], fill: "#FFFFFF" }])).ok, false)
      assert.doesNotMatch(await readFile(join(outputDir, "policy-timeline.json"), "utf8"), /regularPath|boldPath/)
      if (aspectRatio === "16:9") {
        const sample = { rect: { x: 80, y: 80, width: 20, height: 20 }, fill: "#FFFFFF" }
        assert.equal((await verifyMaskPixelsInPng(ffmpeg, join(outputDir, "boundaries", "policy-cut-01-after.png"), [sample])).ok, true)
        assert.equal((await verifyMaskPixelsInPng(ffmpeg, join(outputDir, "boundaries", "policy-cut-02-after.png"), [sample])).ok, false)
      }
    }

    const timeline = buildEditTimeline(spec, capture)
    const outputDir = join(root, "interrupted")
    for (const simulateInterruptStage of /** @type {const} */ (["before-encode", "mid-encode", "before-commit"])) {
      await assert.rejects(renderTimeline(timeline, { sourceVideoPath, outputDir, baseName: "policy", simulateInterruptStage }), /Simulated export interruption/)
      assert.deepEqual(await readdir(outputDir), [])
    }
    await assert.rejects(renderTimeline(timeline, {
      sourceVideoPath, outputDir, baseName: "policy", expectedSourceSha256: "f".repeat(64),
    }), /does not match the capture pin/)
    assert.deepEqual(await readdir(outputDir), [])

    const prior = join(outputDir, "policy.mp4")
    await writeFile(prior, "previous complete export")
    await mkdir(join(outputDir, "policy.vtt"))
    await assert.rejects(renderTimeline(timeline, { sourceVideoPath, outputDir, baseName: "policy" }), /must be a regular file/)
    assert.equal(await readFile(prior, "utf8"), "previous complete export")
    assert.deepEqual(await readdir(outputDir), ["policy.mp4", "policy.vtt"])
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(renderTimeline(timeline, {
      sourceVideoPath, outputDir, baseName: "policy", abortSignal: abort.signal,
    }), { name: "AbortError" })
    assert.deepEqual(await readdir(outputDir), ["policy.mp4", "policy.vtt"])
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

/** @param {string[]} filters @returns {{ x: number, y: number, width: number, height: number }} */
function badgeBox(filters) {
  const match = /^drawbox=x=(\d+):y=(\d+):w=(\d+):h=(\d+):color=0x[0-9a-f]{6}:t=fill$/i.exec(filters[0])
  assert.ok(match, "badge fill box")
  return { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) }
}

test("the disclosure badge never overlaps content, masks, or the focus region", () => {
  const theme = getTheme(spec.theme)
  const label = "Example badge"
  assert.equal(badgeOverlap({ x: 0, y: 0, width: 10, height: 10 }, [{ x: 9, y: 9, width: 5, height: 5 }])?.x, 9)
  assert.equal(badgeOverlap({ x: 0, y: 0, width: 10, height: 10 }, [{ x: 10, y: 0, width: 5, height: 5 }]), undefined)
  const content = { x: 57, y: 64, width: 1806, height: 1016 }
  const canvas = { width: 1920, height: 1080 }
  assert.ok(!badgeOverlap(badgeBox(badgeFilters(label, canvas, theme, [], content)), [content]))
  assert.throws(() => badgeFilters(label, canvas, theme, [], { x: 0, y: 0, width: 1920, height: 1080 }), /No readable simulated disclosure badge/)
  assert.throws(() => badgeFilters(label, { width: 1080, height: 1920 }, theme, [], undefined, [{ x: 0, y: 1700, width: 1080, height: 220 }]),
    /No readable simulated disclosure badge/)

  const capture = captureManifest().stepCaptures[0]
  for (const [aspectRatio, size] of /** @type {const} */ ([["16:9", canvas], ["9:16", { width: 1080, height: 1920 }]])) {
    const step = buildStep(spec.steps[0], capture, aspectRatio, size, theme, label, 0)
    const { scale, pad } = step.transform
    assert.ok(scale && pad)
    const badge = badgeBox([step.filters.at(-3) ?? ""])
    assert.ok(!badgeOverlap(badge, [{ x: pad.x, y: pad.y, ...scale }]), aspectRatio + " badge stays out of the content")
  }
})

test("portrait crops zoom a narrow focus to readable size and fill the panel", () => {
  const theme = getTheme(spec.theme)
  const capture = captureManifest().stepCaptures[0]
  capture.focusRect = { x: 700, y: 300, width: 400, height: 300 }
  capture.masks = []
  const step = buildStep({ ...spec.steps[0], masks: [] }, capture, "9:16", { width: 1080, height: 1920 }, theme, undefined, 0)
  const { crop, scale } = step.transform
  assert.ok(crop && scale)
  assert.ok(scale.width / crop.width >= 1.5, "zoom is at least 1.5x")
  assert.ok(scale.height >= 1400, "panel is filled")
  assert.ok(crop.x <= 700 && crop.x + crop.width >= 1100 && crop.y <= 300 && crop.y + crop.height >= 600, "focus stays inside the crop")
})

/** A step whose focus is a 1496 px notice with a "Details" button at its far right. */
function wideClickStep() {
  const theme = getTheme(spec.theme)
  const capture = { ...captureManifest().stepCaptures[0], readyFrame: 5, endFrame: 80, masks: [],
    focusRect: { x: 212, y: 260, width: 1496, height: 120 } }
  const step = { ...spec.steps[0], masks: [], holdSeconds: 0.5 }
  const click = { frame: 40, rect: { x: 1560, y: 300, width: 120, height: 40 }, point: { x: 1620, y: 320 } }
  const size = { width: 1080, height: 1920 }
  return { theme, capture, step, click, size, build: (/** @type {typeof click[]} */ clicks) =>
    buildStepSegments(step, capture, "9:16", size, theme, undefined, 100, clicks) }
}

test("a portrait step without clicks, or whose clicks are already in frame, stays one segment", () => {
  const { build, capture, step, theme, size } = wideClickStep()
  assert.equal(build([]).length, 1)
  assert.deepEqual(build([]), [buildStep(step, capture, "9:16", size, theme, undefined, 100)])
  const [only] = build([{ frame: 40, rect: { x: 230, y: 300, width: 120, height: 40 }, point: { x: 290, y: 320 } }])
  assert.equal(clickFramingProblem(only, { frame: 40, rect: { x: 230, y: 300, width: 120, height: 40 }, point: { x: 290, y: 320 } }), undefined)
  assert.equal(build([{ frame: 40, rect: { x: 230, y: 300, width: 120, height: 40 }, point: { x: 290, y: 320 } }]).length, 1)
})

test("a click at the far right of a wide focus gets its own window that holds the target and cursor", () => {
  const { build, click } = wideClickStep()
  const [before, after, back, ...rest] = build([click])
  assert.equal(rest.length, 0)
  assert.equal(back.sourceStartFrame, click.frame + 30, "the step crop returns a second after the click")
  assert.deepEqual(back.transform, before.transform, "the return window holds the step focus again")
  assert.equal(back.sourceEndFrame, 80)
  assert.equal(after.sourceEndFrame, back.sourceStartFrame)
  assert.equal(back.holdFrames, 15)
  assert.equal(after.holdFrames, 0)
  assert.equal(build([{ ...click, frame: 60 }]).length, 2, "no return window when the step ends within a second")
  assert.equal(build([click, { ...click, frame: 45 }]).length, 3, "a close second click keeps its window and returns once")
  assert.match(clickFramingProblem(before, click) ?? "", /outside the visible crop/, "the step window alone misses the click")
  assert.equal(clickFramingProblem(after, click), undefined)
  assert.equal(after.sourceStartFrame, click.frame - 15, "the window opens early enough to show the cursor approach")
  assert.equal(before.sourceEndFrame, after.sourceStartFrame)
  assert.equal(before.sourceStartFrame, 5)
  assert.equal(before.endFrame, after.startFrame)
  assert.equal(before.holdFrames, 0)
  assert.equal(back.endFrame, 100 + (80 - 5) + 15)
  const { crop, scale } = after.transform
  assert.ok(crop && scale && scale.width / crop.width >= 1.5, "the click window stays readable")
  assert.ok(crop.x <= 212 + 1496 && crop.x + crop.width >= 1680, "the window reaches the right edge of the notice")
})

test("click framing fails for a crop that excludes the target or sits under the caption", () => {
  const { build, click } = wideClickStep()
  const [before, after] = build([click])
  assert.match(clickFramingProblem(before, click) ?? "", /click target at 1620,320 is outside/)
  const cursorOnly = { ...click, rect: { x: 200, y: 300, width: 40, height: 40 } }
  assert.match(clickFramingProblem(after, cursorOnly) ?? "", /click target at 220,320 is outside/)
  const shifted = { ...after, transform: { ...after.transform, pad: { ...after.transform.pad, y: -400 } } }
  assert.match(clickFramingProblem(/** @type {typeof after} */ (shifted), click) ?? "", /under the caption or badge/)
  assert.match(clickFramingProblem({ transform: {} }, click) ?? "", /no cropped video panel/)
})

test("click markers drive the edit timeline and are validated when present", () => {
  const capture = captureManifest()
  capture.markers.push({ type: "click", stepId: "list", frame: 40, timeSeconds: 40 / 30, rect: { x: 1560, y: 300, width: 120, height: 40 }, point: { x: 1620, y: 320 } })
  capture.totalFrames = 70
  capture.stepCaptures[0].endFrame = 60
  capture.stepCaptures[0].focusRect = { x: 212, y: 260, width: 1496, height: 120 }
  assert.equal(validateCaptureManifest(spec, capture).ok, true)
  assert.deepEqual(stepClicks(capture, "list").map(click => click.frame), [40])
  assert.deepEqual(stepClicks(capture, "other"), [])
  const timeline = buildEditTimeline(spec, capture, { aspectRatio: "9:16" })
  const steps = timeline.segments.filter(segment => segment.kind === "step")
  assert.equal(steps.length, 2)
  assert.equal(timeline.cues.length, 1)
  assert.equal(timeline.cues[0].startFrame, steps[0].startFrame)
  assert.equal(timeline.cues[0].endFrame, steps[1].endFrame)
  assert.equal(buildEditTimeline(spec, capture).segments.filter(segment => segment.kind === "step").length, 1, "16:9 is unchanged")
  const bad = captureManifest()
  bad.markers.push({ type: "click", stepId: "list", frame: 8, timeSeconds: 8 / 30, point: { x: 1620, y: 320 } })
  assert.match(validateCaptureManifest(spec, bad).errors.join("\n"), /click markers/)
  const outside = captureManifest()
  outside.markers.push({ type: "click", stepId: "list", frame: 8, timeSeconds: 8 / 30, rect: { x: 1, y: 1, width: 5, height: 5 }, point: { x: 2000, y: 320 } })
  assert.match(validateCaptureManifest(spec, outside).errors.join("\n"), /click markers/)
})
