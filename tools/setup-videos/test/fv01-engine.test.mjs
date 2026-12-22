import assert from "node:assert/strict"
import { test } from "node:test"
import { buildIdentifierScrubScript, describeFailure, parseAzureCaptureOptions, scrubIdentifiers } from "../lib/azure-storage-capture.mjs"
import { buildCaptureManifest, CaptureError, createStepEngine, projectedEditSeconds } from "../lib/capture-engine.mjs"
import { allowsVerticalCut, FORBIDDEN_ON_SCREEN, validateCaptureManifest, validateScenarioContract } from "../lib/contract.mjs"
import { createStrictFixtureDispatcher, repoRoot } from "../lib/electron-host.mjs"
import { loadAzureStorageFixture } from "../lib/fixtures/azure-storage.mjs"
import { buildEditTimeline } from "../lib/timeline-editor.mjs"
import { scenario } from "../scenarios/fv-01-azure-storage.mjs"
import { getExecutableScenario, getRecordableScenario } from "../scenarios/registry.mjs"

/** @import { CaptureSurface } from "../lib/capture-engine.mjs" */
/** @import { MaskAnchor, ResolvedMask } from "../types.ts" */

const portalSteps = ["create-resource-group", "storage-basics", "storage-security", "review-and-create", "assign-storage-roles"]
const desktopSteps = ["connect-storage", "save-storage"]
const appBuild = {
  packageVersion: "1.0.0", gitCommit: "a".repeat(40), gitDirty: false,
  mainEntrySha256: "2".repeat(64), preloadEntrySha256: "3".repeat(64),
  rendererIndexSha256: "4".repeat(64), rendererAssetsSha256: "5".repeat(64),
}
const storageTarget = { storageAccountName: "tenuvaultbackups0a1b2c", resourceGroup: "tenuvault-backup-rg", location: "westeurope" }

test("the FV-01 spec is a hybrid app-charcoal-coral walkthrough with live Portal and fixture desktop steps", () => {
  const result = validateScenarioContract(scenario, { repoRoot })
  assert.equal(result.ok, true, result.errors.join("\n"))
  assert.equal(scenario.mode, "hybrid")
  assert.equal(scenario.theme, "app-charcoal-coral")
  assert.equal("disclosure" in scenario, false)
  assert.deepEqual(scenario.steps.map(step => step.id), [...portalSteps, ...desktopSteps])
  for (const step of scenario.steps) {
    assert.equal(step.resultProvenance, portalSteps.includes(step.id) ? "live" : "fixture", step.id)
    assert.ok(step.masks?.some(mask => mask.required), step.id)
  }
  assert.equal(scenario.verticalCut?.enabled, true)
  assert.ok(allowsVerticalCut(scenario.id, scenario.mode, scenario.verticalCut?.internalOnly))
  const onScreen = [scenario.title, scenario.intro.title, scenario.intro.eyebrow, ...scenario.intro.subtitleLines,
    scenario.outro.title, scenario.outro.eyebrow, ...scenario.outro.subtitleLines,
    ...scenario.steps.flatMap(step => [step.caption, step.chapter ?? "", step.action])]
  for (const text of onScreen) {
    assert.doesNotMatch(text, /\bdemo\b/i)
    assert.doesNotMatch(text, FORBIDDEN_ON_SCREEN)
  }
  assert.match(scenario.steps.find(step => step.id === "assign-storage-roles")?.caption ?? "", /TenuVault Intune Admins/)
  assert.deepEqual(scenario.expectedDialogs, ["Backup storage for Contoso"])
})

test("the registry records FV-01 through its live runner and keeps fixture lookups strict", () => {
  const fv01 = getRecordableScenario("FV-01")
  assert.equal(fv01.kind, "live")
  assert.equal(typeof fv01.captureLive, "function")
  assert.equal(fv01.docsSurface, "docs-site/src/content/docs/getting-started/create-storage-account.md")
  assert.equal(fv01.readOnly, undefined)
  assert.throws(() => getExecutableScenario("FV-01"), /records a live service/)
  assert.equal(getRecordableScenario("FV-04").kind, "fixture")
})

/**
 * A fake window that records which surface answered each call.
 * @param {string} name @param {{ leak?: string, noFocus?: boolean, log?: string[] }} [options]
 * @returns {CaptureSurface}
 */
function fakeSurface(name, { leak, noFocus, log = [] } = {}) {
  return {
    name,
    waitReady: async () => { log.push(name + ":ready") },
    paint: async () => {},
    measureFocus: async () => noFocus ? undefined : { x: 400, y: 200, width: 800, height: 500 },
    measureMasks: async (/** @type {MaskAnchor[]} */ anchors, /** @type {string} */ fill) => anchors.map(anchor => /** @type {ResolvedMask} */ ({
      id: anchor.id, selector: anchor.selector, required: anchor.required, reason: anchor.reason, fill,
      rect: { x: 1700, y: 0, width: 200, height: 48 },
    })),
    auditText: async () => leak ? ["Contoso", leak] : ["Contoso", "admin@contoso.example", "00000000-0000-0000-0000-000000000000"],
  }
}

/** @param {{ leak?: string }} [options] */
async function runFakeCapture(options = {}) {
  let frame = 0
  const log = /** @type {string[]} */ ([])
  const engine = createStepEngine({ spec: scenario, maskFill: "0x161514", waitForFrame: async () => (frame += 3) })
  engine.use(fakeSurface("portal", { ...options, log }))
  await engine.onArrive({ rect: { x: 0, y: 0, width: 10, height: 10 }, point: { x: 5, y: 5 } })
  for (const id of portalSteps) {
    await engine.step(id, async () => {}, async () => {
      await engine.onArrive({ rect: { x: 900, y: 500, width: 120, height: 32 }, point: { x: 960, y: 516 } })
    })
  }
  await engine.step("connect-storage", async () => { engine.use(fakeSurface("desktop", { log })) }, async () => {
    await engine.note("Check access")
    await engine.onArrive({ rect: { x: 1000, y: 600, width: 140, height: 40 }, point: { x: 1070, y: 620 } })
    await engine.observe()
  })
  await engine.step("save-storage", undefined, async () => {})
  return { engine, totalFrames: frame + 30, log }
}

test("the step engine writes a capture manifest that the contract, edit and verify accept", async () => {
  const { engine, totalFrames, log } = await runFakeCapture()
  assert.deepEqual(log, [...portalSteps.map(() => "portal:ready"), "desktop:ready", "desktop:ready"])
  const manifest = buildCaptureManifest({
    spec: scenario, sourceVideo: scenario.slug + "-raw.mp4", sourceSha256: "1".repeat(64), totalFrames,
    markers: engine.markers, stepCaptures: engine.stepCaptures, audit: engine.audit, appBuild,
    toolVersions: { node: process.version }, clockSeed: "2026-12-09T10:00:00.000Z", capturedAt: "2026-12-13T00:00:00.000Z",
  })
  assert.equal(validateCaptureManifest(scenario, manifest).ok, true)
  assert.equal(manifest.mode, "hybrid")
  assert.deepEqual(manifest.stepCaptures.map(capture => capture.resultProvenance), [...portalSteps.map(() => "live"), "fixture", "fixture"])
  // The click before the first step has no step, so it is not recorded.
  const clicks = manifest.markers.filter(marker => marker.type === "click")
  assert.equal(clicks.length, portalSteps.length + 1)
  assert.ok(clicks.every(click => click.point && click.rect && Number.isSafeInteger(click.frame)))
  const connect = manifest.stepCaptures.find(capture => capture.stepId === "connect-storage")
  assert.deepEqual(connect?.focusRect, { x: 400, y: 200, width: 800, height: 500 })
  assert.equal(manifest.stepCaptures.find(capture => capture.stepId === "create-resource-group")?.focusRect, undefined)
  for (const capture of manifest.stepCaptures) {
    assert.ok(capture.endFrame > capture.readyFrame)
    assert.equal(capture.masks.length, 1)
  }
  assert.ok(manifest.domAuditText?.includes("admin@contoso.example"))
  const seconds = projectedEditSeconds(scenario, manifest.stepCaptures)
  assert.ok(seconds > scenario.intro.durationSeconds + scenario.outro.durationSeconds)
  assert.ok(projectedEditSeconds(scenario, manifest.stepCaptures, true) < seconds)

  // The timeline only records font hashes, so any readable file stands in for DejaVu Sans here.
  const fontOverrides = { regularPath: import.meta.filename, boldPath: import.meta.filename }
  const landscape = buildEditTimeline(scenario, manifest, { repoRoot, fontOverrides })
  assert.equal(landscape.theme, "app-charcoal-coral")
  assert.equal(landscape.cues.length, scenario.steps.length)
  assert.equal(landscape.disclosure, undefined)
  const vertical = buildEditTimeline(scenario, manifest, { repoRoot, fontOverrides, aspectRatio: "9:16" })
  assert.equal(vertical.cues.length, scenario.verticalCut?.stepIds.length)

  assert.throws(() => buildCaptureManifest({
    spec: scenario, sourceVideo: "raw.mp4", sourceSha256: "1".repeat(64), totalFrames: 10,
    markers: engine.markers, stepCaptures: engine.stepCaptures, audit: [], appBuild, toolVersions: {},
  }), /exceeds the decoded frame count/)
})

test("the step engine fails closed on order, window switches, leaks and missing focus", async () => {
  const leak = "11111111-2222-4333-8444-555555555555"
  await assert.rejects(runFakeCapture({ leak }), error => {
    assert.ok(error instanceof CaptureError)
    assert.match(error.message, /unredacted value at step create-resource-group/)
    assert.doesNotMatch(error.message, new RegExp(leak))
    return true
  })
  const engine = createStepEngine({ spec: scenario, maskFill: "0x161514", waitForFrame: async () => 1 })
  await assert.rejects(engine.step("create-resource-group"), /no window to observe/)
  engine.use(fakeSurface("portal"))
  await assert.rejects(engine.step("storage-basics"), /out of scenario order/)
  await assert.rejects(engine.observe(), /active, ready step/)

  const switching = createStepEngine({ spec: scenario, maskFill: "0x161514", waitForFrame: async () => 1 })
  switching.use(fakeSurface("portal"))
  await assert.rejects(switching.step("create-resource-group", undefined, async () => switching.use(fakeSurface("desktop"))),
    /cannot change after a step is ready/)

  let frame = 0
  const unfocused = createStepEngine({ spec: scenario, maskFill: "0x161514", waitForFrame: async () => ++frame })
  unfocused.use(fakeSurface("portal"))
  for (const id of portalSteps) await unfocused.step(id)
  unfocused.use(fakeSurface("desktop", { noFocus: true }))
  await assert.rejects(unfocused.step("connect-storage"), /No visible focus rectangle for step connect-storage/)
})

test("the Azure storage fixture lists only the new account and confirms access for it alone", async () => {
  const fixture = loadAzureStorageFixture(storageTarget)
  assert.equal(fixture.hash, "/portal/settings?section=signin")
  const { ipcHandlers, apiRoutes } = fixture.install()
  const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  const [{ tenantId, clientId }] = /** @type {{ tenantId: string, clientId: string }[]} */ (dispatcher.dispatchIpc("auth:accounts"))
  const body = (/** @type {unknown} */ value) => new TextEncoder().encode(JSON.stringify(value))
  assert.deepEqual(dispatcher.dispatchApi({ path: "/api/list-azure-resources", method: "POST", body: body({ tenantId, appId: clientId }) }), {
    storageAccounts: [{ name: storageTarget.storageAccountName, resourceGroup: storageTarget.resourceGroup, location: "westeurope",
      subscriptionId: "00000000-0000-0000-0000-000000000000" }],
  })
  assert.throws(() => dispatcher.dispatchApi({ path: "/api/list-azure-resources", method: "POST", body: body({ tenantId: "other", appId: clientId }) }),
    /Unexpected storage discovery tenant/)
  await dispatcher.dispatchIpc("backups:verifyAzureStorage", tenantId, clientId, storageTarget.storageAccountName)
  await assert.rejects(Promise.resolve().then(() => dispatcher.dispatchIpc("backups:verifyAzureStorage", tenantId, clientId, "someoneelse")),
    /Unexpected storage access check target/)
  assert.deepEqual(dispatcher.dispatchIpc("mcp:pendingAction"), [])
  assert.throws(() => dispatcher.dispatchApi({ path: "/api/backup/start", method: "POST", body: body({}) }), /Unexpected API route/)
  for (const target of [
    { ...storageTarget, storageAccountName: "Bad-Name" },
    { ...storageTarget, resourceGroup: "group\"); process.exit(1); (\"" },
    { ...storageTarget, location: "west europe" },
  ]) assert.throws(() => loadAzureStorageFixture(target), /Invalid/)
})

test("Portal identifiers are scrubbed, failures stay generic and the live runner refuses to start without its tenant pin", () => {
  assert.equal(scrubIdentifiers("Correlation ID 1A2B3C4D-1111-4222-8333-123456789ABC done"),
    "Correlation ID 00000000-0000-0000-0000-000000000000 done")
  assert.equal(scrubIdentifiers("tvrun-0a1b2c3d4e5f6a7b"), "tvrun-0a1b2c3d4e5f6a7b")
  assert.match(buildIdentifierScrubScript(), /^\(function installIdentifierScrub/)

  const secret = new Error("https://portal.azure.com/#@contoso.onmicrosoft.com/resource/subscriptions/1")
  assert.equal(describeFailure(secret, "signing in to Azure Portal", false), "Recording stopped while signing in to Azure Portal (Error).")
  assert.equal(describeFailure(new Error("Unexpected offline fixture calls: api /api/x"), "recording", true), "Unexpected offline fixture calls: api /api/x")
  assert.equal(describeFailure(new CaptureError("Capture readiness failed for Create"), "recording", false), "Capture readiness failed for Create")

  const pinned = process.env.AZURE_DEV_TENANT_ID
  try {
    delete process.env.AZURE_DEV_TENANT_ID
    assert.throws(() => parseAzureCaptureOptions({}), /AZURE_DEV_TENANT_ID/)
    process.env.AZURE_DEV_TENANT_ID = "00000000-0000-0000-0000-000000000001"
    assert.throws(() => parseAzureCaptureOptions({ location: "West Europe" }), /region name/)
    assert.throws(() => parseAzureCaptureOptions({ resourceGroup: "bad/group" }), /resource group name is invalid/)
    if (process.platform === "linux") {
      assert.deepEqual(parseAzureCaptureOptions({}), { location: "westeurope", resourceGroup: "tenuvault-backup-rg" })
    } else {
      assert.throws(() => parseAzureCaptureOptions({}), /requires Linux/)
    }
  } finally {
    if (pinned === undefined) delete process.env.AZURE_DEV_TENANT_ID
    else process.env.AZURE_DEV_TENANT_ID = pinned
  }
})

test("sign-in diagnostics redact accounts, domains and GUIDs", async () => {
  const { redactSignInText } = await import("../lib/signin-redaction.mjs")
  const text = redactSignInText("Enter password for tv-video-user-ab12@contoso.onmicrosoft.com in 00000000-1111-2222-3333-444444444444 at login.microsoftonline.com")
  assert.equal(text, "Enter password for <email> in <guid> at <domain>")
  assert.equal(redactSignInText("  Use   your password\n instead "), "Use your password instead")
  assert.equal(redactSignInText("Welcome to Ugur Koc Lab", ["Ugur Koc Lab"]), "Welcome to <tenant>")
})
