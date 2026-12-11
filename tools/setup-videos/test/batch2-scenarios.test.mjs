import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { validateCaptureManifest, validateScenarioContract } from "../lib/contract.mjs"
import { findScenarioEntry, getExecutableScenario } from "../scenarios/registry.mjs"

/** @import { CaptureManifest, ScenarioSpec } from "../types.ts" */

const root = resolve(import.meta.dirname, "../../..")
const cli = join(root, "tools/setup-videos/cli.mjs")
const batchIds = /** @type {const} */ (["FV-02", "FV-06", "FV-07", "FV-10", "FV-39"])
const liveWrites = ["FV-06", "FV-07", "FV-39"]
const verticalIds = ["FV-02", "FV-06", "FV-07"]
const tenant = "00000000-0000-0000-0000-00000000000a"
const subscription = "00000000-0000-0000-0000-00000000000b"
const exec = promisify(execFile)

/** @param {string} id */
function batchSpec(id) {
  const entry = findScenarioEntry(id)
  assert.ok(entry)
  return entry.spec
}

test("all five Batch 2 manifests validate locally and declare scoped live preparation", async t => {
  for (const id of batchIds) {
    await t.test(id, () => {
      const spec = batchSpec(id)
      const validation = validateScenarioContract(spec, { repoRoot: root })
      assert.deepEqual(validation.errors, [])
      assert.equal(validation.requiresSimulatedDisclosure, false)
      assert.equal(spec.mode, id === "FV-02" ? "hybrid" : "live")
      assert.equal(!!spec.liveRequiredWrite, liveWrites.includes(id))
      assert.deepEqual(spec.targetSeconds, ["FV-02", "FV-10"].includes(id) ? [120, 180] : [60, 120])
      assert.ok(spec.livePlan)
      assert.equal(spec.livePlan.requiresSubscription, id === "FV-10")
      assert.ok(spec.livePlan.graphDependencies.every(dep => dep.apiVersion === "beta" && dep.method === "GET"))
      assert.ok(spec.steps.every(step => step.resultProvenance === "live"))
      assert.equal(spec.fixture, undefined)
      assert.throws(() => getExecutableScenario(id), /planning-only/)
      if (verticalIds.includes(id)) {
        assert.deepEqual(spec.verticalCut?.canvas, { width: 1080, height: 1920 })
        assert.deepEqual(spec.verticalCut?.targetSeconds, [20, 45])
      } else {
        assert.equal(spec.verticalCut, undefined)
      }
    })
  }
})

test("live-plan validation rejects missing anchors, unsafe Graph declarations, and ineligible vertical cuts", () => {
  const spec = batchSpec("FV-06")
  assert.ok(spec.livePlan)
  assert.ok(spec.verticalCut)
  const errors = /** @param {unknown} manifest */ manifest => validateScenarioContract(manifest, { repoRoot: root }).errors.join("\n")
  assert.match(errors({ ...spec, sourceAnchors: ["src/missing.ts"] }), /missing or outside/)
  assert.match(errors({ ...spec, livePlan: undefined }), /need a livePlan/)
  assert.match(errors({ ...spec, livePlan: { ...spec.livePlan, rollbackPlan: [] } }), /nonempty rollbackPlan/)
  assert.match(errors({ ...spec, livePlan: {
    ...spec.livePlan, graphDependencies: [{ ...spec.livePlan.graphDependencies[0], apiVersion: "v1.0" }],
  } }), /explicitly declare apiVersion beta/)
  assert.match(errors({ ...spec, verticalCut: { ...spec.verticalCut, canvas: { width: 1920, height: 1080 } } }), /1080×1920/)
  assert.match(errors({ ...spec, verticalCut: { ...spec.verticalCut, targetSeconds: [19, 46] } }), /20–45/)
  for (const id of ["FV-10", "FV-39", "FV-03"]) {
    assert.match(errors({ ...spec, id, verticalCut: { ...spec.verticalCut, internalOnly: true } }), /Vertical cuts require a flagship/)
  }
})

/** @param {ScenarioSpec} spec @returns {CaptureManifest} */
function captureMetadata(spec) {
  const buildHash = "0".repeat(64)
  return {
    schemaVersion: 1, scenarioId: spec.id, mode: spec.mode,
    fps: 30, width: 1920, height: 1080, sourceVideo: "capture.mp4",
    sourceSha256: buildHash, totalFrames: spec.steps.length * 30,
    capturedAt: "2025-01-01T10:00:00Z", toolVersions: {},
    appBuild: {
      packageVersion: "1.0.0", gitCommit: "0".repeat(40), gitDirty: false,
      mainEntrySha256: buildHash, preloadEntrySha256: buildHash, rendererIndexSha256: buildHash, rendererAssetsSha256: buildHash,
    },
    markers: spec.steps.map((step, index) => ({
      type: "ready", stepId: step.id, frame: index * 30, timeSeconds: index, readyOk: true, spinnerCount: 0,
    })),
    stepCaptures: spec.steps.map((step, index) => ({
      stepId: step.id, readyFrame: index * 30, endFrame: (index + 1) * 30, readyVerified: true, spinnerCount: 0,
      resultProvenance: "live", masks: (step.masks ?? []).map(mask => ({
        ...mask, fill: "#111111", rect: { x: 30, y: 30, width: 400, height: 50 },
      })),
    })),
  }
}

test("capture metadata cannot substitute a fixture for any live write outcome", () => {
  for (const id of liveWrites) {
    const spec = batchSpec(id)
    const capture = captureMetadata(spec)
    assert.deepEqual(validateCaptureManifest(spec, capture).errors, [])
    const outcome = capture.stepCaptures.at(-1)
    assert.ok(outcome)
    outcome.resultProvenance = "fixture"
    const result = validateCaptureManifest(spec, capture)
    assert.equal(result.ok, false)
    assert.match(result.errors.join("\n"), /Live-required writes require live evidence/)
  }
})

// The CLI child cannot reach live services or launch browsers, az, or any
// other subprocess. Legacy fixture tools may import child_process, but cannot use it.
const offlineGuard = `
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module"
const deny = () => { throw new Error("Offline CLI attempted external I/O") }
globalThis.fetch = deny
const subprocess = createRequire(import.meta.url)("node:child_process")
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) subprocess[name] = deny
syncBuiltinESMExports()
registerHooks({
  resolve(specifier, context, next) {
    if (/^(node:)?(?:net|tls|http2?|https|dns|dgram)(?:\\/|$)|playwright|lokka.*client/i.test(specifier)) deny()
    return next(specifier, context)
  },
})
`

test("new gate libraries only import local and filesystem or data primitives", async () => {
  const modules = ["live-gate.mjs", "pre-write-report.mjs", "run-journal.mjs", "lokka-preflight.mjs"]
  for (const module of modules) {
    const source = await readFile(join(root, "tools/setup-videos/lib", module), "utf8")
    assert.doesNotMatch(source, /(?:node:)?(?:child_process|https?|net|tls|dgram|playwright)["']/)
  }
})

test("Batch 2 CLI dry-run, preflight, and verification work with network, subprocesses, and Playwright blocked", async t => {
  const dir = await mkdtemp(join(tmpdir(), "video-offline-cli-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const preload = join(dir, "offline-guard.mjs")
  const lokka = join(dir, "lokka.json")
  const capture = join(dir, "capture.json")
  await writeFile(preload, offlineGuard)

  const env = {
    PATH: dir,
    AZURE_DEV_TENANT_ID: tenant,
    AZURE_DEV_SUBSCRIPTION_ID: subscription,
  }
  /** @param {string[]} args @param {Record<string, string>} [overrides] */
  const run = (args, overrides) => exec(process.execPath, ["--import", preload, cli, ...args], { env: { ...env, ...overrides } })
  await writeFile(lokka, JSON.stringify({ name: "Lokka Lab", environment: "lab", tenantIds: [tenant] }))
  for (const id of batchIds) {
    const { stdout } = await run(["dry-run", id])
    assert.match(stdout, new RegExp("Pre-write report for " + id))
    assert.match(stdout, /Target tenants pending offline input/)
    for (const plan of ["Proposed writes", "Rollback plan", "Owned-ID cleanup plan", "Verification plan"]) assert.ok(stdout.includes(plan))

    const flags = id === "FV-10" ? ["--subscription", subscription] : []
    const { stdout: result } = await run(["preflight", id, "--tenant", tenant, ...flags, "--lokka", lokka])
    assert.deepEqual(JSON.parse(result), {
      scenarioId: id, labConnectionVerified: true, checkedDependencies: batchSpec(id).livePlan?.graphDependencies.length,
      writeExecutionEnabled: false,
    })
    await writeFile(capture, JSON.stringify(captureMetadata(batchSpec(id))))
    const { stdout: verified } = await run(["verify", id, "--manifest", capture])
    assert.deepEqual(JSON.parse(verified), {
      scenarioId: id, ok: true, manifestValidated: true, captureMetadataChecked: true, mediaChecked: false, errors: [],
    })
    await assert.rejects(run(["record", id, "--out", dir]), /planning-only/)
  }

  const { stdout } = await run(["dry-run", "FV-10", "--tenant", tenant, "--subscription", subscription])
  assert.match(stdout, /Target tenant 1 \[redacted ID\]/)
  assert.match(stdout, /Subscription \[redacted ID\]/)
  assert.ok(!stdout.includes(tenant) && !stdout.includes(subscription))
  await assert.rejects(run(["preflight", "FV-10", "--tenant", tenant, "--subscription", subscription]), /LOKKA_UNAVAILABLE/)
  await assert.rejects(run(["preflight", "FV-10", "--tenant", tenant, "--lokka", lokka]), /TARGET_SUBSCRIPTION_MISSING/)
  await assert.rejects(run(["preflight", "FV-10", "--tenant", tenant, "--subscription", subscription, "--lokka", lokka],
    { AZURE_FORBID_TENANT_ID: tenant }), /TENANT_FORBIDDEN/)
  await writeFile(lokka, "{ invalid JSON")
  await assert.rejects(run(["preflight", "FV-10", "--tenant", tenant, "--subscription", subscription, "--lokka", lokka]),
    /LOKKA_INPUT_INVALID/)
  const substituted = captureMetadata(batchSpec("FV-39"))
  substituted.stepCaptures[0].resultProvenance = "fixture"
  await writeFile(capture, JSON.stringify(substituted))
  await assert.rejects(run(["verify", "FV-39", "--manifest", capture]), error => {
    assert.ok(error instanceof Error && "stdout" in error && typeof error.stdout === "string")
    assert.equal(JSON.parse(error.stdout).ok, false)
    assert.match(error.stdout, /live evidence/)
    return true
  })
  await assert.rejects(run(["verify", "FV-39", "--aspect", "9:16"]), /no vertical preset/)
})
