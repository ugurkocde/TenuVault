import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { findVideoTools } from "../lib/electron-host.mjs"
import { prepareWindowsCapture, windowsCapturePreflight } from "../lib/recorder-win.mjs"
import { sha256File } from "../lib/timeline-editor.mjs"

const exec = promisify(execFile)
const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url))
const labTenant = "00000000-0000-0000-0000-000000000000"
const region = { x: 0, y: 0, width: 1920, height: 1080 }
const mask = { x: 36, y: 36, width: 250, height: 55 }
const appBuild = {
  packageVersion: "1.0.0", gitCommit: "0".repeat(40), gitDirty: false,
  mainEntrySha256: "1".repeat(64), preloadEntrySha256: "2".repeat(64),
  rendererIndexSha256: "3".repeat(64), rendererAssetsSha256: "4".repeat(64),
}

/** @param {string} rawSha256 */
function sidecarFor(rawSha256) {
  const steps = [
    { stepId: "check-eligibility", readySeconds: 0, endSeconds: 49 },
    { stepId: "approve-windows-access", readySeconds: 49, endSeconds: 59 },
    { stepId: "capture-installer", readySeconds: 59, endSeconds: 110 },
    { stepId: "verify-retained-installer", readySeconds: 110, endSeconds: 120 },
  ]
  return {
    schemaVersion: 1, scenarioId: "FV-09", rawSha256,
    capture: {
      platform: "win32", windowsBuild: 26100, region, capturedAt: "2026-01-01T00:00:00.000Z",
      labCaptureReviewed: true, appBuild,
    },
    markers: steps.map(step => ({
      ...step, readyVerified: true, spinnerCount: 0, redactionRegions: [{ ...mask }],
      focusRect: { x: 675, y: 175, width: 530, height: 420 },
    })),
  }
}

/** @param {string} [joinStatus] @param {unknown} [displays] */
function fakeWindows(joinStatus = ` AzureAdJoined : YES\r\n TenantId : ${labTenant}\r\n MdmUrl : https://mdm.invalid/enroll\r\n`,
  displays = [region]) {
  /** @type {string[]} */
  const calls = []
  /** @type {NonNullable<Parameters<typeof windowsCapturePreflight>[0]>} */
  const options = {
    platform: "win32", osRelease: "10.0.26100", machineName: "DEMO-LAB",
    env: { TV_VIDEO_WINDOWS_LAB_HOST: "demo-lab", AZURE_DEV_TENANT_ID: labTenant },
    region, redactionRegions: [mask],
    run: async (file, args) => {
      calls.push(file)
      if (file === "dsregcmd.exe") {
        assert.deepEqual(args, ["/status"])
        return joinStatus
      }
      assert.equal(file, "powershell.exe")
      assert.ok(args.includes("-NonInteractive"))
      return JSON.stringify(displays)
    },
    verifyToolchain: async ({ captureBackend }) => {
      calls.push("media-toolchain")
      assert.equal(captureBackend, "gdigrab")
      return {
        ffmpegSha256: "0".repeat(64), ffprobeSha256: "0".repeat(64),
        ffmpegVersion: "ffmpeg version test", ffprobeVersion: "ffprobe version test",
        mediaPinned: false, fontsPinned: false, pinned: false,
      }
    },
  }
  return { calls, options }
}

test("Windows capture preflight reports a ready lab VM without exposing identifiers", async () => {
  const { calls, options } = fakeWindows()
  const report = await windowsCapturePreflight(options)
  assert.equal(report.ok, true)
  assert.equal(report.windowsBuild, 26100)
  assert.ok(Object.values(report.checks).every(Boolean))
  assert.deepEqual(report.blockers, [])
  assert.match(report.warnings.join(" "), /enrollment hint/)
  assert.doesNotMatch(JSON.stringify(report), /mdm\.invalid|DEMO-LAB|00000000/i)
  assert.deepEqual(calls, ["dsregcmd.exe", "powershell.exe", "media-toolchain"])
})

test("Windows preflight stops before host probes off Windows or without a matching lab marker", async () => {
  const { calls, options } = fakeWindows()
  const wrongPlatform = await windowsCapturePreflight({ ...options, platform: "linux" })
  assert.equal(wrongPlatform.ok, false)
  assert.equal(wrongPlatform.windowsBuild, null)
  assert.match(wrongPlatform.blockers.join(" "), /Windows demo lab VM/)
  const wrongHost = await windowsCapturePreflight({ ...options, machineName: "OTHER" })
  assert.equal(wrongHost.ok, false)
  assert.match(wrongHost.blockers.join(" "), /TV_VIDEO_WINDOWS_LAB_HOST/)
  const forbidden = await windowsCapturePreflight({
    ...options, env: { ...options.env, AZURE_FORBID_TENANT_ID: labTenant },
  })
  assert.equal(forbidden.ok, false)
  assert.match(forbidden.blockers.join(" "), /AZURE_FORBID_TENANT_ID/)
  assert.deepEqual(calls, [])
})

test("Windows preflight blocks incomplete join information even with an MDM URL", async () => {
  const { calls, options } = fakeWindows("AzureAdJoined : NO\r\nMdmUrl : https://mdm.invalid/enroll")
  const report = await windowsCapturePreflight(options)
  assert.equal(report.ok, false)
  assert.equal(report.checks.mdmUrlPresent, true)
  assert.equal(report.checks.azureAdJoined, false)
  assert.equal(report.checks.allowedTenant, false)
  assert.deepEqual(calls, ["dsregcmd.exe"])

  const blankMdm = fakeWindows(`AzureAdJoined : YES\nTenantId : ${labTenant}\nMdmUrl :   \nDeviceId : example\n`)
  const blankReport = await windowsCapturePreflight(blankMdm.options)
  assert.equal(blankReport.checks.mdmUrlPresent, false)
  assert.match(blankReport.blockers.join(" "), /MDM enrollment URL hint/)
})

test("Windows preflight reports unavailable media tools and invalid frame bounds", async () => {
  const { options } = fakeWindows(undefined, [{ ...region, width: 1600 }])
  const report = await windowsCapturePreflight({
    ...options, redactionRegions: [{ ...mask, x: 1920 }],
    verifyToolchain: async () => { throw new Error("private diagnostic") },
  })
  assert.equal(report.ok, false)
  assert.equal(report.checks.captureRegion, false)
  assert.equal(report.checks.redactionBounds, false)
  assert.equal(report.checks.mediaToolchain, false)
  assert.match(report.blockers.join(" "), /capture region.*mask regions.*FFmpeg/)
  assert.doesNotMatch(JSON.stringify(report), /private diagnostic/)
})

test("Windows ingest rejects an unpinned source and invalid annotations before opening media", async t => {
  const root = await mkdtemp(join(tmpdir(), "tenuvault-fv09-invalid-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const rawPath = join(root, "raw.mp4")
  const sidecarPath = join(root, "capture.json")
  await writeFile(rawPath, "Bytes that cannot be parsed as video.")
  const valid = sidecarFor(await sha256File(rawPath))
  /** @param {unknown} data @param {RegExp} error */
  async function reject(data, error) {
    await writeFile(sidecarPath, JSON.stringify(data))
    await assert.rejects(prepareWindowsCapture({ rawPath, sidecarPath }), error)
  }
  await reject({ rawSha256: "0".repeat(64) }, /SHA-256 does not match/)
  await reject({ ...valid, rawSha256: undefined }, /requires the raw capture SHA-256 pin/)
  const [first, ...remainder] = valid.markers
  await reject({ ...valid, markers: [{ ...first, stepId: "unknown" }, ...remainder] }, /unknown scenario step/)
  await reject({ ...valid, markers: remainder }, /missing the marker for check-eligibility/)
  await reject({ ...valid, markers: [first, first, ...remainder] }, /duplicate scenario step/)
  await reject({
    ...valid, markers: [{ ...first, redactionRegions: [{ ...mask, x: 1850 }] }, ...remainder],
  }, /requires at least one valid in-frame redaction region/)
  await reject({ ...valid, markers: [{ ...first, endSeconds: 50 }, ...remainder] }, /overlapping frame bounds/)
  await reject({ ...valid, markers: [{ ...first, readyVerified: false }, ...remainder] }, /operator-verified readiness/)
  assert.deepEqual((await readdir(root)).sort(), ["capture.json", "raw.mp4"])
})

test("Windows ingest CLI renders and verifies both cuts of a synthetic capture", { timeout: 240_000 }, async t => {
  let tools
  try {
    tools = await findVideoTools()
  } catch (error) {
    if (process.env.TV_VIDEO_ENFORCE_TOOLCHAIN_PIN === "1") throw error
    t.skip("FFmpeg/FFprobe are unavailable. The synthetic ingest needs the setup video toolchain.")
    return
  }
  const root = await mkdtemp(join(tmpdir(), "tenuvault-fv09-ingest-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const raw = join(root, "raw.mp4")
  const sidecar = join(root, "capture.json")
  await exec(tools.ffmpeg, [
    "-v", "error", "-f", "lavfi", "-i", "color=c=white:size=1920x1080:rate=30:duration=120",
    "-vf", "drawbox=x=675:y=175:w=530:h=420:color=orange:t=fill",
    "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-pix_fmt", "yuv420p", raw,
  ])
  const pin = await sha256File(raw)
  const annotations = sidecarFor(pin)
  const last = annotations.markers.at(-1)
  assert.ok(last)
  last.endSeconds = 120.5
  await writeFile(sidecar, JSON.stringify(annotations))
  await assert.rejects(prepareWindowsCapture({ rawPath: raw, sidecarPath: sidecar }), /invalid or overlapping frame bounds/)
  last.endSeconds = 120
  // PowerShell can emit a BOM when saving UTF-8 JSON.
  await writeFile(sidecar, "\uFEFF" + JSON.stringify(annotations))

  for (const aspect of ["16:9", "9:16"]) {
    const out = join(root, aspect === "16:9" ? "landscape" : "portrait")
    if (aspect === "16:9") await mkdir(out)
    const { stdout } = await exec(process.execPath, [
      cli, "ingest", "FV-09", "--raw", raw, "--sidecar", sidecar, "--out", out,
      ...(aspect === "9:16" ? ["--aspect", aspect] : []),
    ], { env: { ...process.env, FFMPEG_PATH: tools.ffmpeg, FFPROBE_PATH: tools.ffprobe } })
    const { baseName, manifestPath, report } = JSON.parse(stdout)
    assert.equal(baseName, aspect === "16:9" ? "fv-09-app-backup" : "fv-09-app-backup-vertical")
    assert.equal(report.ok, true)
    assert.deepEqual(report.errors, [])
    for (const check of ["Bundle boundary", "MP4 hygiene", "MP4 masked segments", "Timeline matches capture", ".vtt sync", ".srt sync"]) {
      assert.equal(report.checks[check], true, check)
    }
    for (const suffix of [".mp4", ".vtt", ".srt", "-transcript.md", "-chapters.txt", "-poster.png", "-timeline.json"]) {
      assert.ok((await stat(join(out, baseName + suffix))).size > 0, suffix)
    }
    assert.ok((await readdir(join(out, "boundaries"))).length > 0)
    assert.ok(!(await readdir(out)).includes("capture-manifest.json"))
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    assert.equal(manifest.scenarioId, "FV-09")
    assert.equal(manifest.totalFrames, 3600)
    assert.equal(manifest.sourceSha256, pin)
    assert.deepEqual(manifest.appBuild, appBuild)
    assert.deepEqual(manifest.stepCaptures.map(/** @param {{ readyFrame: number }} step */ step => step.readyFrame), [0, 1470, 1770, 3300])
  }
  assert.ok(!(await readdir(root)).some(name => name.includes("ingest-lock")))
})
