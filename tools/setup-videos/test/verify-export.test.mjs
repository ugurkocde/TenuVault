import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { chromium } from "playwright"
import { LIVE_REQUIRED_SCENARIO_IDS, validateCaptureManifest, validateScenarioContract } from "../lib/contract.mjs"
import { buildEmbedHtml } from "../lib/embed-player.mjs"
import { createStrictFixtureDispatcher } from "../lib/electron-host.mjs"
import { clearDefaultTrackLanguage } from "../lib/mp4-boxes.mjs"
import { assertWalkthroughHeaderClear } from "../lib/verify-embed.mjs"
import { MissingMandatoryMaskError, resolveMasksForCanvas, verifyMaskPixelsInPng } from "../lib/redaction.mjs"
import { buildEditTimeline, renderTimeline, sha256File } from "../lib/timeline-editor.mjs"
import { extractVideoFrame, verifyExport } from "../lib/verify-export.mjs"

/** @import { AspectRatio, CaptureManifest, ScenarioSpec } from "../types.ts" */

const exec = promisify(execFile)
const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg"

/** @type {ScenarioSpec} */
const spec = {
  id: "FV-04", slug: "offline-backup", title: "Verify a backup", mode: "fixture", theme: "app-charcoal-coral",
  fixture: "offline-backup", sourceAnchors: ["tools/setup-videos/lib/timeline-editor.mjs"], targetSeconds: [60, 120],
  intro: { eyebrow: "TenuVault", title: "Run a backup", subtitleLines: ["Review changes & scope"], durationSeconds: 0.1 },
  outro: { eyebrow: "TenuVault", title: "Review the backup", subtitleLines: [], durationSeconds: 0.1 },
  mandatoryMasks: [{ id: "identity", selector: ".identity", required: true, reason: "Cover identity." }],
  steps: [
    {
      id: "open-dialog", chapter: "Choose a scope", caption: "Open the dialog & select <All> to back up the demo policies.",
      action: "Open backup dialog.", ready: { selector: "[role=dialog]", timeoutMs: 2000 },
      focus: { id: "dialog", selector: "[role=dialog]", crop16x9: true, crop9x16: true, highlight: true },
      resultProvenance: "fixture", holdSeconds: 0.2,
    },
    {
      id: "review", chapter: "Review backup", caption: "Review the backup result.",
      action: "View backup details.", ready: { selector: "main", timeoutMs: 2000 },
      resultProvenance: "fixture", holdSeconds: 0.1,
    },
  ],
  posterStep: "open-dialog", verticalCut: { enabled: true, targetSeconds: [20, 45], stepIds: ["open-dialog", "review"] },
}

/** @returns {CaptureManifest} */
function captureManifest() {
  const starts = [2, 10]
  return {
    schemaVersion: 1, scenarioId: spec.id, mode: spec.mode, fps: 30, width: 1920, height: 1080,
    appBuild: {
      packageVersion: "1.0.0", gitCommit: "a".repeat(40), gitDirty: false,
      mainEntrySha256: "2".repeat(64), preloadEntrySha256: "3".repeat(64),
      rendererIndexSha256: "4".repeat(64), rendererAssetsSha256: "5".repeat(64),
    },
    sourceVideo: "source.mp4", sourceSha256: "1".repeat(64), totalFrames: 18,
    capturedAt: "2025-01-01T00:00:00Z", toolVersions: {}, domAuditText: ["Contoso"],
    markers: spec.steps.map((step, index) => ({
      type: "ready", stepId: step.id, frame: starts[index], timeSeconds: starts[index] / 30, readyOk: true, spinnerCount: 0,
    })),
    stepCaptures: spec.steps.map((step, index) => ({
      stepId: step.id, readyFrame: starts[index], endFrame: starts[index] + 7, readyVerified: true, spinnerCount: 0,
      resultProvenance: "fixture", focusRect: { x: 620, y: 210, width: 600, height: 440 },
      masks: [{
        id: "identity", selector: ".identity", required: true, reason: "Cover identity.",
        fill: "#161514", rect: { x: 750.25, y: 322.5, width: 100.5, height: 41 },
      }],
    })),
  }
}

test("locked scenarios reject fixture mode and fixture results", () => {
  for (const id of LIVE_REQUIRED_SCENARIO_IDS) {
    for (const mode of /** @type {const} */ (["fixture", "hybrid", "live"])) {
      const locked = { ...spec, id, mode }
      const result = validateScenarioContract(locked)
      assert.equal(result.ok, false, id + " " + mode)
      assert.match(result.errors.join("\n"), /live-required policy/)
      assert.throws(() => buildEditTimeline(locked, captureManifest()), /live-required policy/)
    }
  }
})

test("capture and editor reject missing masks, missing ready events, and spinners", () => {
  const missingMask = captureManifest()
  missingMask.stepCaptures[0].masks = []
  assert.match(validateCaptureManifest(spec, missingMask).errors.join("\n"), /required mask/)
  assert.throws(() => buildEditTimeline(spec, missingMask), MissingMandatoryMaskError)

  const invalidLayout = captureManifest()
  invalidLayout.stepCaptures[0].masks[0].rect.width = 0
  assert.throws(() => resolveMasksForCanvas(invalidLayout.stepCaptures[0].masks, invalidLayout), MissingMandatoryMaskError)

  const missingEvent = captureManifest()
  missingEvent.markers.shift()
  assert.match(validateCaptureManifest(spec, missingEvent).errors.join("\n"), /ready event/)
  assert.throws(() => buildEditTimeline(spec, missingEvent), /ready event/)

  const spinner = captureManifest()
  spinner.markers[0].spinnerCount = 1
  assert.match(validateCaptureManifest(spec, spinner).errors.join("\n"), /zero spinners/)
  assert.throws(() => buildEditTimeline(spec, spinner), /zero spinners/)
  spinner.markers[0].spinnerCount = 0
  spinner.stepCaptures[0].spinnerCount = 1
  assert.throws(() => buildEditTimeline(spec, spinner), /still has spinners/)
})

test("strict capture fixture rejects unregistered IPC and API routes", () => {
  const fixture = createStrictFixtureDispatcher({}, {})
  assert.throws(() => fixture.dispatchIpc("backup:unexpected"), /Unexpected IPC channel/)
  assert.throws(() => fixture.dispatchApi({ path: "/api/backup/unexpected" }), /Unexpected API route/)
})

test("the jump link lands below the fixed Starlight chrome and the header check catches a missing offset", async () => {
  const browser = await chromium.launch()
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport })
      await page.setContent(buildEmbedHtml({ title: "Test", videoUrl: "", posterUrl: "", captionsUrl: "" }))
      const embed = page.locator(".tv-walkthrough")
      await page.getByRole("link", { name: "Jump to walkthrough" }).click()
      await assertWalkthroughHeaderClear(embed)
      await page.addStyleTag({ content: ".tv-walkthrough .tv-walkthrough-stage { scroll-margin-top: 0 !important; }" })
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.getByRole("link", { name: "Jump to walkthrough" }).click()
      await assert.rejects(assertWalkthroughHeaderClear(embed), /header overlaps/)
      await page.close()
    }
  } finally {
    await browser.close()
  }
})

test("offline export verification checks both aspect ratios and rejects damaged derivatives", { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "tenuvault-verify-test-"))
  try {
    const sourceVideoPath = join(root, "source.mp4")
    await exec(ffmpeg, [
      "-v", "error", "-f", "lavfi", "-i", "color=c=white:s=1920x1080:r=30",
      "-vf", "drawbox=x=650:y=400:w=550:h=200:color=blue:t=fill:enable='gte(n,5)'",
      "-frames:v", "18", "-c:v", "libx264", "-threads", "2", sourceVideoPath,
    ])
    const capture = captureManifest()
    capture.sourceSha256 = await sha256File(sourceVideoPath)
    const captureManifestPath = join(root, "capture.json")
    await writeFile(captureManifestPath, JSON.stringify(capture))
    const outputDir = join(root, "exports")
    const landscapeName = "offline-backup"
    const portraitName = "offline-backup-vertical"
    const basePath = join(outputDir, landscapeName)
    const options = { spec, outputDir, baseName: landscapeName, captureManifestPath, skipDurationBounds: true }
    const landscape = buildEditTimeline(spec, capture)
    for (const [aspectRatio, baseName] of /** @type {Array<[AspectRatio, string]>} */ ([["16:9", landscapeName], ["9:16", portraitName]])) {
      const timeline = buildEditTimeline(spec, capture, { aspectRatio })
      await renderTimeline(timeline, { sourceVideoPath, outputDir, baseName, extractCutBoundaries: true })
    }

    for (const [aspectRatio, baseName, ratio] of /** @type {const} */ ([
      ["16:9", landscapeName, 16 / 9], ["9:16", portraitName, 9 / 16],
    ])) {
      await t.test(`${aspectRatio} plays, seeks and toggles every WebVTT cue at both docs widths`, async () => {
        const desktopStillPath = join(root, baseName + "-desktop.png")
        const mobileStillPath = join(root, baseName + "-mobile.png")
        const result = await verifyExport({ ...options, aspectRatio, baseName, desktopStillPath, mobileStillPath })
        assert.equal(result.ok, true, result.errors.join("\n"))
        assert.ok(result.embed, "Required desktop and mobile embed verification did not run.")
        for (const [metrics, still, width] of /** @type {const} */ ([
          [result.embed.desktop, desktopStillPath, 768], [result.embed.mobile, mobileStillPath, 358],
        ])) {
          assert.ok(metrics, "Embed verifier did not report this viewport.")
          if (aspectRatio === "9:16" && width === 768) {
            assert.ok(metrics.width >= 330 && metrics.width < width)
            assert.ok(metrics.height < 800)
          } else {
            assert.equal(metrics.width, width)
          }
          assert.ok(Math.abs(metrics.width / metrics.height - ratio) < 0.01)
          assert.equal(metrics.cueCount, 2)
          assert.equal(metrics.activeCueCount, 1)
          assert.equal(metrics.playbackVerified, true)
          assert.ok((metrics.playbackAdvancedSeconds ?? 0) > 0)
          assert.equal(metrics.verifiedCueCount, 2)
          assert.equal(metrics.stillWidth, width)
          assert.ok(metrics.changedVideoPixels > 50)
          assert.equal((await readFile(still)).readUInt32BE(16), width)
        }
      })
    }
    assert.equal((await readdir(join(outputDir, "boundaries"))).length, 12)
    await t.test("SRT keeps plain text while WebVTT escapes cue text", async () => {
      for (const name of [landscapeName, portraitName]) {
        assert.match(await readFile(join(outputDir, name + ".srt"), "utf8"), /dialog & select <All>/)
        assert.match(await readFile(join(outputDir, name + ".vtt"), "utf8"), /dialog &amp; select &lt;All&gt;/)
      }
    })
    await t.test("duration bounds are enforced by default", async () => {
      const result = await verifyExport({ ...options, skipDurationBounds: false, verifyEmbed: false })
      assert.match(result.errors.join("\n"), /target bounds/)
    })

    /** @param {RegExp} message */
    async function rejectsExport(message) {
      const result = await verifyExport({ ...options, verifyEmbed: false })
      assert.equal(result.ok, false)
      assert.match(result.errors.join("\n"), message)
    }
    /** @param {string} suffix @param {(text: string) => string} change @param {RegExp} message */
    async function rejectsChangedText(suffix, change, message) {
      const path = basePath + suffix
      const original = await readFile(path, "utf8")
      const altered = change(original)
      assert.notEqual(altered, original)
      try {
        await writeFile(path, altered)
        await rejectsExport(message)
      } finally {
        await writeFile(path, original)
      }
    }
    await t.test("acceptance verification requires the capture manifest", async () => {
      const result = await verifyExport({ ...options, captureManifestPath: undefined, verifyEmbed: false })
      assert.equal(result.ok, false)
      assert.match(result.errors.join("\n"), /Capture manifest path is required/)
    })
    await t.test("capture manifests, raw files, and DOM audits stay outside the bundle", async () => {
      const insideManifest = join(outputDir, "input.json")
      try {
        await copyFile(captureManifestPath, insideManifest)
        const result = await verifyExport({ ...options, captureManifestPath: insideManifest, verifyEmbed: false })
        assert.equal(result.ok, false)
        assert.match(result.errors.join("\n"), /Capture manifest must be outside the publishable bundle/)
      } finally {
        await rm(insideManifest, { force: true })
      }
      for (const filename of ["fixture-raw.mp4", "capture-manifest.json", "dom-audit.json", "masks.png", "boundaries/mask.png"]) {
        const path = join(outputDir, filename)
        try {
          await writeFile(path, "{}")
          await rejectsExport(new RegExp("Unexpected entry in publishable bundle: " + filename))
        } finally {
          await rm(path, { force: true })
        }
      }
      const staging = join(outputDir, ".tenuvault-staging-leftover")
      try {
        await mkdir(staging)
        await writeFile(join(staging, "source-capture"), "unexpected raw staging")
        await rejectsExport(/Unexpected entry in publishable bundle: \.tenuvault-staging-leftover/)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      const unsafeStill = join(outputDir, "desktop.png")
      const result = await verifyExport({ ...options, desktopStillPath: unsafeStill })
      assert.equal(result.ok, false)
      assert.match(result.errors.join("\n"), /Docs evidence must be outside/)
      assert.ok(!(await readdir(outputDir)).includes("desktop.png"))
      await rejectsChangedText("-timeline.json", value => JSON.stringify({
        ...JSON.parse(value), domAuditText: ["Contoso"],
      }), /DOM audit key in publishable JSON/)
    })
    await t.test("batch MP4 verification detects an unmasked interior frame with intact stills", async () => {
      const video = basePath + ".mp4"
      const backup = join(root, "masked.mp4")
      const step = landscape.segments[1]
      assert.equal(step.kind, "step")
      const frame = step.startFrame + 2
      assert.ok(frame > step.startFrame && frame < step.endFrame - 1)
      assert.notEqual(frame, landscape.posterFrame)
      const { x, y, width, height } = step.outputMasks[0].rect
      const filter = `drawbox=x=${x}:y=${y}:w=${width}:h=${height}:color=white:t=fill:enable='eq(n,${frame})'`
      await rename(video, backup)
      try {
        await exec(ffmpeg, [
          "-v", "error", "-i", backup, "-vf", filter, "-c:v", "libx264", "-crf", "0",
          "-threads", "2", "-map_metadata", "-1", "-movflags", "+faststart", video,
        ])
        await clearDefaultTrackLanguage(video)
        const result = await verifyExport({ ...options, verifyEmbed: false })
        assert.equal(result.ok, false)
        assert.equal(result.checks?.["MP4 hygiene"], true, result.errors.join("\n"))
        assert.equal(result.checks?.["Stills match MP4"], true, result.errors.join("\n"))
        assert.deepEqual(result.errors.map(error => error.split(":")[0]), ["MP4 masked segments"])
        assert.match(result.errors.join("\n"), new RegExp(`open-dialog frame ${frame} mask identity`))
      } finally {
        await rename(backup, video)
      }
    })
    await t.test("masked poster and boundary PNGs must match their exact MP4 frames", async () => {
      const step = landscape.segments[1]
      assert.equal(step.kind, "step")
      const afterFrame = landscape.cutBoundaries[0].afterFrame
      assert.notEqual(afterFrame, landscape.posterFrame)
      for (const [still, originalFrame, substituteFrame, label] of /** @type {const} */ ([
        [basePath + "-poster.png", landscape.posterFrame, afterFrame, "Poster PNG"],
        [join(outputDir, "boundaries", landscapeName + "-cut-01-after.png"), afterFrame, landscape.posterFrame, landscapeName + "-cut-01-after.png"],
      ])) {
        const original = join(root, "original-still.png")
        await rename(still, original)
        try {
          await extractVideoFrame(basePath + ".mp4", substituteFrame, still)
          assert.equal((await verifyMaskPixelsInPng(ffmpeg, still, step.outputMasks)).ok, true)
          const result = await verifyExport({ ...options, verifyEmbed: false })
          assert.equal(result.ok, false)
          assert.deepEqual(result.errors, [
            `Stills match MP4: ${label} frame ${originalFrame}: PNG pixels do not match the video frame.`,
          ])
        } finally {
          await rename(original, still)
        }
      }
    })
    await t.test("privacy scans reject raw GUIDs and forbidden customer names", async () => {
      await rejectsChangedText(".vtt", value => value.replace("Open the dialog", "12345678-9abc-4def-8123-456789abcdef"), /\.vtt.*privacy violation \(guid\)/)
      await rejectsChangedText("-transcript.md", value => value + "\nApple Inc\n", /transcript\.md.*privacy violation \(forbidden-name\)/)
      try {
        await writeFile(captureManifestPath, JSON.stringify({ ...capture, domAuditText: ["Apple Inc"] }))
        await rejectsExport(/Capture DOM audit.*privacy violation/)
      } finally {
        await writeFile(captureManifestPath, JSON.stringify(capture))
      }
    })
    await t.test("overlapping VTT cues and a demo disclosure fail sync checks", async () => {
      await rejectsChangedText(".vtt", value => value.replace(/\n[\d:.]+ --> ([\d:.]+)\nReview/, "\n00:00:00.101 --> $1\nReview"), /overlaps, is out of order/)
      await rejectsChangedText("-transcript.md", value => value + "\nThis walkthrough uses simulated results.\n", /must not call the walkthrough simulated/)
    })
    await t.test("MP4 metadata and moov after mdat are rejected", async () => {
      const mp4 = basePath + ".mp4"
      const backup = join(root, "original.mp4")
      await rename(mp4, backup)
      try {
        await exec(ffmpeg, ["-v", "error", "-i", backup, "-c", "copy", "-metadata", "comment=lab-secret", "-movflags", "+faststart", mp4])
        await clearDefaultTrackLanguage(mp4)
        await rejectsExport(/non-allowlisted metadata/)
        await exec(ffmpeg, ["-v", "error", "-y", "-i", backup, "-c", "copy", mp4])
        await rejectsExport(/moov before mdat/)
      } finally {
        await rename(backup, mp4)
      }
    })
    await t.test("missing or unmasked cut-boundary stills fail verification", async () => {
      const still = join(outputDir, "boundaries", landscapeName + "-cut-01-after.png")
      const original = join(root, "original.png")
      const plain = join(root, "plain.png")
      await extractVideoFrame(sourceVideoPath, 2, plain)
      await rename(still, original)
      try {
        await rejectsExport(/cut-01-after\.png/)
        await copyFile(plain, still)
        await rejectsExport(/Stills match MP4: .*cut-01-after\.png frame 3: PNG pixels do not match/)
      } finally {
        await rename(original, still)
      }
    })
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})
