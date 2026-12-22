import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { FLAGSHIP_VERTICAL_IDS } from "../lib/contract.mjs"
import { createStrictFixtureDispatcher, findVideoTools, repoRoot } from "../lib/electron-host.mjs"
import { installAlertDeliveries, loadAlertDeliveriesFixture } from "../lib/fixtures/alert-deliveries.mjs"
import { loadCustomBaselinesFixture } from "../lib/fixtures/custom-baselines.mjs"
import { installGovernance } from "../lib/fixtures/governance.mjs"
import { clientId, installManualBackup, storageAccountName, tenantId } from "../lib/fixtures/manual-backup.mjs"
import { loadNativeFrameworkFixture } from "../lib/fixtures/native-framework.mjs"
import { loadSettingsExplorerFixture } from "../lib/fixtures/settings-explorer.mjs"

import { scanTextForLeaks } from "../lib/redaction.mjs"
import { resolvePinnedFonts } from "../lib/theme-tokens.mjs"
import { computeAppBuildIdentity, loadToolchainLock, verifyMediaToolchain } from "../lib/toolchain.mjs"
import { getExecutableScenario, listScenarios, SCENARIO_REGISTRY } from "../scenarios/registry.mjs"

const exec = promisify(execFile)
const { startDisplay, startRecording } = createRequire(import.meta.url)("../lib/recorder.mjs")

test("the frame clock points to a decoded frame after the X11 display changes", { timeout: 30_000 }, async () => {
  const { ffmpeg } = await findVideoTools()
  const root = await mkdtemp(join(tmpdir(), "tenuvault-frame-clock-"))
  try {
    const display = await startDisplay()
    try {
      const { env } = display
      const outputPath = join(root, "capture.mp4")
      const recording = await startRecording({ display: display.display, env, fps: 30, outputPath, ffmpeg, trackFrames: true })
      let red
      let green
      try {
        await assert.rejects(recording.waitForFrame(1), /Timed out waiting/)
        await exec("xsetroot", ["-solid", "#ff0000"], { env })
        red = await recording.waitForFrame()
        await exec("xsetroot", ["-solid", "#00ff00"], { env })
        green = await recording.waitForFrame()
        assert.ok(green > red)
      } finally {
        await recording.stop()
      }
      await assert.rejects(recording.waitForFrame(), /ffmpeg exited/)
      for (const [frame, channel] of [[red, 0], [green, 1]]) {
        const { stdout } = await exec(ffmpeg, [
          "-v", "error", "-i", outputPath, "-vf", `select=eq(n\\,${frame}),scale=2:2,format=rgb24`,
          "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "-",
        ], { encoding: "buffer" })
        assert.equal(stdout.length, 12)
        assert.ok(stdout[channel] > 230 && stdout[1 - channel] < 20, `Frame ${frame} RGB: ${Array.from(stdout.subarray(0, 3))}`)
      }
    } finally {
      await display.stop()
    }
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test("fixture dispatch refuses unknown IPC channels and exact API paths", () => {
  const dispatcher = createStrictFixtureDispatcher({ "auth:accounts": () => [] }, { "/api/list-backups": () => ({ backups: [] }) })
  assert.deepEqual(dispatcher.dispatchIpc("auth:accounts"), [])
  assert.deepEqual(dispatcher.dispatchIpc("api", { path: "/api/list-backups" }), { backups: [] })
  assert.throws(() => dispatcher.dispatchIpc("auth:refresh"), /Unexpected IPC channel/)
  assert.throws(() => dispatcher.dispatchIpc("constructor"), /Unexpected IPC channel/)
  assert.throws(() => dispatcher.dispatchIpc("api", { path: "/api/list-backups?different=true" }), /Unexpected API route/)
  assert.throws(() => dispatcher.dispatchApi({ path: "/api/backup/delete" }), /Unexpected API route/)
  assert.deepEqual(dispatcher.unexpectedCalls, [
    { kind: "ipc", target: "auth:refresh" }, { kind: "ipc", target: "constructor" },
    { kind: "api", target: "/api/list-backups?different=true" }, { kind: "api", target: "/api/backup/delete" },
  ])
})

test("offline walkthroughs report Local MCP off and refuse setup and approvals", () => {
  for (const { id, mode } of listScenarios()) {
    if (mode !== "fixture") continue
    const { ipcHandlers, apiRoutes } = getExecutableScenario(id).loadFixture().install()
    const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
    assert.deepEqual(dispatcher.dispatchIpc("mcp:pendingAction"), [], id)
    assert.deepEqual(dispatcher.dispatchIpc("mcp:status"), {
      enabled: false, serverRunning: false, pendingCount: 0, mode: "read-only",
    }, id)
    assert.throws(() => dispatcher.dispatchIpc("mcp:setSettings", { enabled: true }), /Unexpected IPC channel/, id)
    assert.throws(() => dispatcher.dispatchIpc("mcp:resolveAction", "demo", "approve"), /Unexpected IPC channel/, id)
  }
})

test("governance fixture applies the baseline upgrade only after resolve, review and approval", () => {
  const { ipcHandlers, apiRoutes } = installGovernance()
  const { dispatchApi } = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  const contoso = "11111111-2222-4333-8444-555555555551"
  /** @param {Record<string, unknown>} body @returns {any} */
  const call = body => dispatchApi({ path: "/api/baseline-upgrades", method: "POST", body: new TextEncoder().encode(JSON.stringify({ tenantId: contoso, ...body })) })
  assert.deepEqual(call({ action: "list" }).upgrades, [])
  assert.throws(() => call({ action: "get", id: "upgrade-oib-36" }), /Upgrade not found/)
  call({ action: "compare", installId: "install-oib-windows", commit: "8d4e7b0" })
  assert.throws(() => call({ action: "create-change-set", id: "upgrade-oib-36", policyKeys: null }), /Resolve every conflict/)
  const settings = [{ policyKey: "defender", settingKey: "device_vendor_msft_policy_config_defender_cloudblocklevel", choice: "local" }]
  assert.equal(call({ action: "resolve", id: "upgrade-oib-36", settings, policies: [] }).upgrade.status, "ready")
  const { changeSet } = call({ action: "create-change-set", id: "upgrade-oib-36", policyKeys: null })
  const base = { id: "upgrade-oib-36", changeSetId: changeSet.id }
  assert.throws(() => call({ action: "change-apply", ...base, contentHash: changeSet.contentHash, confirm: true }), /Approve the change set first/)
  const preview = call({ action: "change-preview", ...base })
  assert.equal(preview.approval.valid, false)
  call({ action: "change-approve", ...base, contentHash: preview.contentHash, targetFingerprint: preview.targetFingerprint, reviewer: "", note: "" })
  assert.equal(call({ action: "change-apply", ...base, contentHash: changeSet.contentHash, confirm: true }).changeSet.status, "applied")
  assert.equal(call({ action: "get", id: "upgrade-oib-36" }).upgrade.status, "applied")
  assert.throws(() => call({ tenantId: "11111111-2222-4333-8444-555555555553", action: "list" }), /Only the selected tenant/)
})

test("governance fixture records hygiene reviews, customizations and standards only for valid requests", () => {
  const { ipcHandlers, apiRoutes } = installGovernance()
  const { dispatchApi, unexpectedCalls } = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  const contoso = "11111111-2222-4333-8444-555555555551"
  /** @param {string} path @param {Record<string, unknown>} body @returns {any} */
  const call = (path, body) => dispatchApi({ path, method: "POST", body: new TextEncoder().encode(JSON.stringify({ tenantId: contoso, ...body })) })
  assert.equal(call("/api/hygiene", { action: "scan" }).scans.length, 2)
  assert.equal(call("/api/hygiene", { action: "acknowledge", findingId: "hyg-wifi-duplicate", note: "Kept" }).finding.status, "acknowledged")
  assert.throws(() => call("/api/hygiene", { action: "acknowledge", findingId: "hyg-wifi-duplicate", note: "" }), /Only an open finding/)

  assert.throws(() => call("/api/standards", { action: "create-customization", title: "No owner", settingKey: "a", reason: "b", owner: "" }), /needs owner/)
  const { customization } = call("/api/standards", { action: "create-customization", title: "T", settingKey: "s", policyName: "", value: "", reason: "r", owner: "o", expiresAt: "2027-06-30" })
  assert.equal(customization.expiresAt, "2027-06-30T00:00:00.000Z")
  assert.equal(call("/api/standards", { action: "revise-customization", id: "cust-meeting-lock", owner: "Facilities IT", why: "Owner changed" }).customization.version, 2)
  assert.throws(() => call("/api/standards", { action: "revise-customization", id: "cust-usb-imaging", owner: "x", why: "y" }), /Only an active/)

  const source = { type: "manual", reference: "exports" }
  const created = call("/api/standards", { action: "standard-create", standardKey: "edge-browser-security", name: "Edge Browser Security", changeNotes: "n", source,
    policies: [{ name: "Edge browser security" }], parameters: [{ name: "idle", label: "Idle", type: "integer", required: false, default: 30 }], bindings: [] }).standard
  assert.equal(created.title, "Edge Browser Security v1")
  assert.throws(() => call("/api/standards", { action: "standard-create", standardKey: "secure-workstation", name: "Again", changeNotes: "n", source, policies: [{ name: "x" }], parameters: [] }), /Unexpected standard key/)
  assert.throws(() => call("/api/standards", { action: "standard-configure", id: "adopt-workstation", versionId: "std-workstation-v1" }), /Unexpected adoption configuration/)
  call("/api/standards", { action: "standard-configure", id: "adopt-workstation", versionId: "std-workstation-v2" })
  const { adoption, state } = call("/api/standards", { action: "get-adoption", id: "adopt-workstation" })
  assert.equal(adoption.versionId, "std-workstation-v2")
  assert.equal(state.configuredVersion, 2)
  assert.deepEqual(unexpectedCalls, [])
})

test("manual backup fixture exposes changes only after the third progress poll", () => {
  const { ipcHandlers, apiRoutes } = installManualBackup()
  const { dispatchApi, unexpectedCalls } = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  /** @param {string} path @param {Record<string, unknown>} body */
  const post = (path, body = {}) => dispatchApi({ path, method: "POST", body: new TextEncoder().encode(JSON.stringify(body)) })
  assert.equal(/** @type {{ backups: unknown[] }} */ (post("/api/list-backups")).backups.length, 3)
  const { jobId } = /** @type {{jobId: string}} */ (post("/api/backup/start", { tenantId, appId: clientId, storageAccountName }))
  assert.throws(() => post("/api/backup-changes", { backupId: jobId }), /Unknown completed demo backup/)
  for (const progress of [35, 75, 100]) {
    const status = /** @type {{progress: number, isComplete: boolean}} */ (post("/api/backup/status", { jobId }))
    assert.equal(status.progress, progress)
    assert.equal(status.isComplete, progress === 100)
  }
  const { backups } = /** @type {{ backups: Array<{id: string, coverage: string}> }} */ (post("/api/list-backups"))
  assert.equal(backups.length, 4)
  assert.equal(backups[0].id, jobId)
  assert.equal(backups[0].coverage, "incomplete")
  assert.equal(/** @type {{changes: unknown[]}} */ (post("/api/backup-changes", { backupId: jobId })).changes.length, 4)
  assert.deepEqual(unexpectedCalls, [])
})

test("alert delivery fixture supplies read-only, leak-free delivery details", () => {
  const { ipcHandlers, apiRoutes } = installAlertDeliveries()
  const { dispatchApi, unexpectedCalls } = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  const { tenantId } = loadAlertDeliveriesFixture().replacements
  /** @param {string} action @param {string} [deliveryId] */
  const post = (action, deliveryId) => dispatchApi({
    path: "/api/notifications", method: "POST",
    body: new TextEncoder().encode(JSON.stringify({ action, tenantId, deliveryId })),
  })
  const status = /** @type {{ deliveries: Array<{ id: string, state: string }> }} */ (post("get-status"))
  assert.equal(status.deliveries.length, 4)
  assert.deepEqual(new Set(status.deliveries.map(({ state }) => state)), new Set(["sent", "failed", "pending"]))
  assert.equal(scanTextForLeaks(JSON.stringify(status)).ok, true)
  for (const { id, state } of status.deliveries) {
    const delivery = /** @type {{ id: string, state: string }} */ (post("get-delivery", id))
    const { layout } = /** @type {{ layout: { version: number } }} */ (post("get-card-layout", id))
    assert.equal(delivery.id, id)
    assert.equal(delivery.state, state)
    assert.equal(layout.version, 1)
    for (const data of [delivery, layout]) assert.equal(scanTextForLeaks(JSON.stringify(data)).ok, true, id)
  }
  for (const action of ["retry-delivery", "test-channel", "test-rule", "add-channel", "update-channel", "revoke-channel"]) {
    assert.throws(() => post(action), { message: "Read-only alert deliveries fixture forbids action: " + action })
  }
  assert.deepEqual(post("get-status"), status)
  assert.deepEqual(unexpectedCalls, [])
})

test("scenario registry exposes the executable Batch 1 walkthroughs", () => {
  const batchIds = ["FV-03", "FV-04", "FV-05", "FV-08", "FV-11", "FV-12", "FV-13", "FV-38", "FV-40"]
  // Walkthroughs added after Batch 1. Every one is a fixture scenario whose fixture opens its route.
  const laterIds = SCENARIO_REGISTRY.filter(({ captureLive }) => !captureLive).map(({ spec }) => spec.id).filter(id => !batchIds.includes(id))
  assert.ok(laterIds.length > 0)
  for (const id of laterIds) assert.equal(getExecutableScenario(id).spec.mode, "fixture", id)
  // Live desktop walkthroughs record the built app in the lab tenant, never from a fixture.
  for (const { spec, captureLive } of SCENARIO_REGISTRY.filter(({ spec }) => spec.liveAdapter === "tenuvault-lab")) {
    assert.equal(spec.mode, "live", spec.id)
    assert.equal(typeof captureLive, "function", spec.id)
    assert.ok(spec.steps.every(step => step.resultProvenance === "live"), spec.id)
  }
  // One walkthrough per docs page or section.
  const surfaces = SCENARIO_REGISTRY.map(({ docsSurface }) => docsSurface)
  assert.equal(new Set(surfaces).size, surfaces.length)
  const backup = getExecutableScenario("FV-04")
  const alerts = getExecutableScenario("FV-08")
  for (const id of batchIds) {
    const entry = getExecutableScenario(id)
    assert.ok(entry.docsSurface)
    assert.ok(entry.appRoute)
    assert.equal(typeof entry.loadFixture, "function")
    assert.equal(typeof entry.runSteps, "function")
    assert.equal(entry.spec.mode, "fixture")
    assert.equal(entry.spec.verticalCut?.enabled, true)
    if (!FLAGSHIP_VERTICAL_IDS.has(id)) assert.equal(entry.spec.verticalCut?.internalOnly, true)
  }
  assert.notEqual(backup.docsSurface, alerts.docsSurface)
  assert.notEqual(backup.appRoute, alerts.appRoute)
  assert.notEqual(backup.loadFixture, alerts.loadFixture)
  assert.notEqual(backup.runSteps, alerts.runSteps)
  assert.throws(() => getExecutableScenario("FV-01"), /FV-01 records a live service/)
})

test("scenario registry exposes the operations and app walkthroughs", () => {
  for (const id of ["FV-18", "FV-46", "FV-47", "FV-48", "FV-49", "FV-50", "FV-51", "FV-52", "FV-53"]) {
    const entry = getExecutableScenario(id)
    assert.match(entry.docsSurface, /^docs-site\/src\/content\/docs\/.+\.mdx?(#[a-z0-9-]+)?$/)
    assert.ok(entry.appRoute)
    assert.equal(typeof entry.loadFixture, "function")
    assert.equal(typeof entry.runSteps, "function")
    assert.equal(entry.spec.mode, "fixture")
    assert.equal(entry.spec.verticalCut, undefined)
  }
})

// The heading id Astro gives a markdown heading (github-slugger), for the plain headings the docs use.
/** @param {string} text */
const headingId = (text) => text.replace(/`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim().toLowerCase()
  .replace(/[^a-z0-9 _-]/g, "").replace(/ /g, "-")

test("each walkthrough has its own place on an existing docs page", async () => {
  const surfaces = SCENARIO_REGISTRY.map(entry => entry.docsSurface)
  assert.equal(new Set(surfaces).size, surfaces.length)
  for (const surface of surfaces) {
    const [page, section] = surface.split("#")
    assert.ok(existsSync(join(repoRoot, page)), page)
    if (!section) continue
    const headings = (await readFile(join(repoRoot, page), "utf8")).split("\n").filter(line => /^#{2,4} /.test(line))
      .map(line => headingId(line.replace(/^#+ /, "")))
    assert.ok(headings.includes(section), `${surface}: no heading with that id`)
  }
})

test("baseline and framework walkthroughs run offline with internal vertical cuts", () => {
  for (const id of ["FV-20", "FV-21", "FV-22"]) {
    const entry = getExecutableScenario(id)
    assert.equal(entry.spec.mode, "fixture")
    assert.match(entry.docsSurface, /^docs-site\/src\/content\/docs\/baselines\//)
    assert.equal(entry.spec.verticalCut?.enabled, true)
    assert.equal(entry.spec.verticalCut?.internalOnly, true)
    assert.equal(entry.loadFixture().hash, entry.appRoute)
  }
})

/** @param {(request: import("../lib/electron-host.mjs").FixtureRequest) => unknown} route @param {Record<string, unknown>} body */
const post = (route, body) => route({ path: "", method: "POST", body: new TextEncoder().encode(JSON.stringify({ tenantId, ...body })) })

test("settings explorer fixture shows tenant usage only after a scan", async () => {
  const { apiRoutes } = loadSettingsExplorerFixture().install()
  const oib = apiRoutes["/api/oib"]
  const id = "device_vendor_msft_policy_config_defender_allowrealtimemonitoring"
  assert.equal(/** @type {any} */ (await post(oib, { action: "settings-explorer-usage", id })).scannedAt, null)
  assert.equal(/** @type {any} */ (await post(oib, { action: "settings-explorer-search", query: "real-time", category: "", page: 0 })).total, 6)
  await post(oib, { action: "oib-conflict-scan", appId: clientId })
  assert.equal(/** @type {any} */ (await post(oib, { action: "settings-explorer-usage", id })).policies.length, 3)
  await assert.rejects(async () => post(oib, { action: "oib-deploy" }), /forbids action: oib-deploy/)
})

test("custom baseline fixture saves versions and rebases in memory only", () => {
  const { apiRoutes } = loadCustomBaselinesFixture().install()
  const route = apiRoutes["/api/custom-baselines"]
  const get = () => /** @type {any} */ (post(route, { action: "get", id: "baseline-contoso-windows" }))
  assert.equal(get().baseline.currentVersion, 2)
  assert.equal(get().baseline.latestKnownRelease.tag, "windows-v3.7")
  for (const action of ["deploy", "delete", "archive", "compare-tenant"]) {
    assert.throws(() => post(route, { action, id: "baseline-contoso-windows" }), { message: "Read-only custom baseline fixture forbids action: " + action })
  }
})

test("native framework fixture runs one comparison job and keeps its scope", () => {
  const { apiRoutes } = loadNativeFrameworkFixture().install()
  const route = apiRoutes["/api/frameworks"]
  const target = { appId: clientId, frameworkId: "cyber-essentials" }
  assert.equal(/** @type {any} */ (post(route, { ...target, action: "native-history" })).history.length, 2)
  assert.throws(() => post(route, { ...target, action: "native-start", scope: { platforms: ["windows"] } }), /Unexpected framework fixture comparison/)
  post(route, { ...target, action: "native-start", scope: { platforms: ["windows", "macos", "tenant"] } })
  /** @type {any} */
  let job
  for (let poll = 0; poll < 5; poll++) job = /** @type {any} */ (post(route, { action: "native-jobs" })).jobs[0]
  assert.equal(job.status, "completed")
  assert.equal(/** @type {any} */ (post(route, { ...target, action: "native-history" })).history[0].runId, job.runId)
  assert.throws(() => post(route, { ...target, action: "native-delete", runId: job.runId }), /forbids action: native-delete/)
})

test("the local check captures every offline walkthrough", async () => {
  // docker/run.sh check records every scenario that cli.mjs list marks (fixture).
  const runScript = await readFile(join(repoRoot, "tools/setup-videos/docker/run.sh"), "utf8")
  assert.match(runScript, /cli list \| awk '\/\\\(fixture\\\)\/ \{ print \$1 \}'/)
  // Live scenarios (FV-01) need Azure and are recorded with local.mjs record.
  const expected = SCENARIO_REGISTRY.filter(entry => !entry.readOnly && !entry.captureLive).map(entry => entry.spec.id)
  const checked = SCENARIO_REGISTRY.filter(entry => entry.spec.mode === "fixture").map(entry => entry.spec.id)
  assert.deepEqual(checked.sort(), expected.sort())
})

const sha256 = /^[a-f0-9]{64}$/

test("media toolchain checks required capabilities and enforces the lock", async () => {
  const lock = loadToolchainLock()
  assert.equal(lock.schemaVersion, 1)
  const { linuxX64: media } = lock.media
  const { dejavuSans: fontPins } = lock.fonts
  for (const hash of [
    media.archiveSha256, media.ffmpegSha256, media.ffprobeSha256, fontPins.regularSha256, fontPins.boldSha256,
  ]) assert.match(hash, sha256)
  assert.match(media.ffmpegVersionPrefix, /^ffmpeg version /)
  assert.match(media.ffprobeVersionPrefix, /^ffprobe version /)

  const binaries = await findVideoTools()
  const fonts = resolvePinnedFonts()
  // Success requires x11grab, libx264, and drawtext capability checks.
  const report = await verifyMediaToolchain({ ...binaries, fonts, enforcePin: false })
  assert.match(report.ffmpegSha256, sha256)
  assert.match(report.ffprobeSha256, sha256)
  assert.match(report.ffmpegVersion, /^ffmpeg version /)
  assert.match(report.ffprobeVersion, /^ffprobe version /)
  assert.equal(report.pinned, report.mediaPinned && report.fontsPinned)
  if (report.pinned) assert.deepEqual(await verifyMediaToolchain({ ...binaries, fonts, enforcePin: true }), report)
  else await assert.rejects(verifyMediaToolchain({ ...binaries, fonts, enforcePin: true }), /Toolchain lock mismatch/)
  await assert.rejects(verifyMediaToolchain({
    ...binaries, fonts: { ...fonts, regularSha256: "0".repeat(64) }, enforcePin: true,
  }), /Toolchain lock mismatch: .*DejaVu Sans fonts/)
})

test("built application identity pins all entry points and omits local paths", async t => {
  if (!existsSync(join(repoRoot, "out/main/index.js"))) {
    assert.notEqual(process.env.TV_VIDEO_REQUIRE_BUILT_APP, "1", "Expected npm run build to produce out/main/index.js.")
    t.skip("Built app is absent. Run npm run build to verify its identity.")
    return
  }
  const identity = await computeAppBuildIdentity(repoRoot)
  const { packageVersion, gitCommit, gitDirty, ...hashes } = identity
  assert.ok(packageVersion)
  assert.match(gitCommit, /^(?:[a-f0-9]{40}|unknown)$/)
  assert.equal(typeof gitDirty, "boolean")
  assert.deepEqual(Object.keys(hashes).sort(), [
    "mainEntrySha256", "preloadEntrySha256", "rendererAssetsSha256", "rendererIndexSha256",
  ])
  for (const hash of Object.values(hashes)) assert.match(hash, sha256)
  assert.equal(scanTextForLeaks(JSON.stringify(identity)).ok, true)
})
