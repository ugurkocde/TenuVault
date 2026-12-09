import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { validateCaptureManifest, validateScenarioContract } from "../lib/contract.mjs"
import { MissingMandatoryMaskError, resolveMasksForCanvas, scanTextForLeaks, verifyMaskPixelsInPng } from "../lib/redaction.mjs"
import { buildEditTimeline, renderTimeline, sha256File } from "../lib/timeline-editor.mjs"

/** @import { CaptureManifest, ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
const spec = {
  id: "FV-04", slug: "policy-list", title: "Policy list", mode: "fixture", theme: "app-charcoal-coral",
  fixture: "policy-list", sourceAnchors: ["tools/setup-videos/lib/timeline-editor.mjs"], targetSeconds: [60, 120],
  disclosure: { badgeText: "Simulated data", transcriptLine: "This video shows simulated results." },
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

test("scenario and capture gates require provenance, disclosures, readiness and in-frame masks", () => {
  const valid = validateScenarioContract(spec)
  assert.equal(valid.ok, true, valid.errors.join("\n"))
  assert.equal(valid.requiresSimulatedDisclosure, true)
  assert.match(validateScenarioContract({ ...spec, mode: "live" }).errors.join("\n"), /fixture result in live mode/)
  assert.match(validateScenarioContract({ ...spec, id: "FV-06" }).errors.join("\n"), /live-required policy/)
  assert.match(validateScenarioContract({ ...spec, disclosure: undefined }).errors.join("\n"), /transcript disclosure/)
  const capture = captureManifest()
  capture.stepCaptures[0].masks[0].rect.x = 1919
  assert.match(validateCaptureManifest(spec, capture).errors.join("\n"), /required mask/)
  assert.throws(() => resolveMasksForCanvas(capture.stepCaptures[0].masks, capture), MissingMandatoryMaskError)
  assert.equal(scanTextForLeaks("Contoso Demo, operator@contoso.example, 00000000-0000-0000-0000-000000000000").ok, true)
  assert.deepEqual(scanTextForLeaks("sig=secret Fabrikam Inc lab-vm client@example.org", { denylist: ["Fabrikam Inc"] }).findings.map(f => f.kind), [
    "email", "secret", "metadata",
  ])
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
      assert.match(await readFile(join(outputDir, "policy-transcript.md"), "utf8"), /simulated results/)
      assert.deepEqual(await readdir(join(outputDir, "boundaries")), [
        "policy-cut-01-after.png", "policy-cut-01-before.png", "policy-cut-02-after.png", "policy-cut-02-before.png",
      ])
      const poster = join(outputDir, "policy-poster.png")
      const pixels = await verifyMaskPixelsInPng(ffmpeg, poster, step.outputMasks)
      assert.equal(pixels.ok, true, JSON.stringify(pixels))
      assert.equal((await verifyMaskPixelsInPng(ffmpeg, poster, [{ ...step.outputMasks[0], fill: "#FFFFFF" }])).ok, false)
      assert.doesNotMatch(await readFile(join(outputDir, "policy-timeline.json"), "utf8"), /regularPath|boldPath/)
      if (aspectRatio === "16:9") {
        const sample = { rect: { x: 8, y: 8, width: 20, height: 20 }, fill: "#FFFFFF" }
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
