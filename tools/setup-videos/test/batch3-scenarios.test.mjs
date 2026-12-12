import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { validateScenarioContract } from "../lib/contract.mjs"
import { createStrictFixtureDispatcher, repoRoot } from "../lib/electron-host.mjs"
import { SCENARIO_REGISTRY, getExecutableScenario } from "../scenarios/registry.mjs"

const ids = ["FV-18", "FV-20", "FV-21", "FV-22", "FV-23", "FV-26", "FV-27", "FV-28",
  "FV-43", "FV-44", "FV-45", "FV-46", "FV-47", "FV-48"]
const videoRoot = join(repoRoot, "tools/setup-videos")

const identifiers = [
  /\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /\b(?:\/subscriptions\/|subscriptionIds?\s*[:=]\s*["'])[^/"'\s]+/i,
  /\b[\w-]+\.(?:onmicrosoft\.com|com|net|org|io|example|invalid)\b/i,
  /\b(?:contoso|fabrikam|northwind|litware|adatum)\b/i,
]

test("scenario IDs and slugs are unique across the full registry", () => {
  for (const key of /** @type {const} */ (["id", "slug"])) {
    assert.equal(new Set(SCENARIO_REGISTRY.map(({ spec }) => spec[key])).size, SCENARIO_REGISTRY.length)
  }
})

for (const id of ids) {
  test(id + " manifest and offline fixture", () => {
    const { spec, docsSurface, appRoute, loadFixture } = getExecutableScenario(id)
    assert.deepEqual(validateScenarioContract(spec, { repoRoot }).errors, [])
    assert.equal(spec.mode, "fixture")
    assert.equal(spec.theme, "app-charcoal-coral")
    assert.deepEqual(spec.targetSeconds, [60, 120])
    assert.match(spec.disclosure?.badgeText ?? "", / · Simulated /)
    assert.match(spec.disclosure?.transcriptLine ?? "", /simulated .*data/i)
    assert.ok(spec.steps.every(step => step.resultProvenance === "fixture"))
    const masks = [...spec.mandatoryMasks ?? [], ...spec.steps.flatMap(step => step.masks ?? [])]
    assert.ok(masks.some(mask => mask.id === "sidebar-tenant-identity" && mask.required))
    assert.ok(!spec.verticalCut?.enabled)
    for (const internalOnly of [false, true]) {
      const proposedCut = { enabled: true, internalOnly, targetSeconds: [20, 45], stepIds: [spec.posterStep] }
      assert.ok(validateScenarioContract({ ...spec, verticalCut: proposedCut }, { repoRoot }).errors
        .some(error => error.includes("Vertical cuts require")), id + " must reject an enabled vertical cut")
    }
    assert.ok(docsSurface?.startsWith("docs-site/"))
    for (const path of [...spec.sourceAnchors, docsSurface]) {
      assert.ok(statSync(join(repoRoot, path)).isFile(), path)
    }

    const scenarioSource = readFileSync(join(videoRoot, "scenarios", spec.slug + ".mjs"), "utf8")
    const fixtureSource = readFileSync(join(videoRoot, "lib", "fixtures", spec.fixture + ".mjs"), "utf8")
    const fixture = loadFixture()
    assert.equal(fixture.hash, appRoute)
    const { ipcHandlers, apiRoutes, storage } = fixture.install()
    assert.match(storage.get("tenuvault_tenants") ?? "", /Demo Tenant A/)
    for (const pattern of identifiers) {
      for (const input of [scenarioSource, fixtureSource, ...storage.values(), JSON.stringify(fixture.replacements)]) {
        assert.doesNotMatch(input, pattern)
      }
    }
    const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
    assert.throws(() => dispatcher.dispatchIpc("demo:unknown"), /Unexpected IPC channel/)
    assert.throws(() => dispatcher.dispatchApi({ path: "/api/demo-unknown", method: "POST" }), /Unexpected API route/)
  })
}

test("FV-47 exposes list only and cannot reconcile or retry an interrupted write", () => {
  const { ipcHandlers, apiRoutes } = getExecutableScenario("FV-47").loadFixture().install()
  const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  /** @param {string} action @param {string} [path] */
  const post = (action, path = "/api/restore-journal") => dispatcher.dispatchApi({
    path,
    method: "POST",
    body: new TextEncoder().encode(JSON.stringify({
      action, tenantId: "demo-tenant-a", key: "demo-write-interrupted", confirmed: true, objectId: "demo-object",
    })),
  })
  const { records } = /** @type {{records: Array<{state: string}>}} */ (post("list"))
  assert.deepEqual(records.map(record => record.state), ["complete", "uncertain"])
  for (const action of ["applied", "not-applied", "new-operation", "retry", "reconcile"]) {
    assert.throws(() => post(action), /only supports list/)
  }
  for (const action of ["save-recovery", "reconcile"]) {
    assert.throws(() => post(action, "/api/restore-safety"), /only supports list/)
  }
  assert.throws(() => dispatcher.dispatchApi({ path: "/api/restore-backup" }), /Unexpected API route/)
  assert.ok(Object.keys(ipcHandlers).every(channel => !/restore|retry|reconcile/i.test(channel)))
})

test("FV-28 simulates the licensing transitions without registering a billing handler", () => {
  const { ipcHandlers, apiRoutes } = getExecutableScenario("FV-28").loadFixture().install()
  const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  /** @param {string} key */
  const status = key => /** @type {Record<string, unknown>} */ (dispatcher.dispatchIpc("license:status"))[key]
  assert.equal(status("plan"), "community")
  dispatcher.dispatchIpc("license:chooseCommunity", "demo-tenant-a")
  dispatcher.dispatchIpc("license:tenantTrialAction", "demo-tenant-a", "resume_trial")
  assert.equal(/** @type {Array<{source: string}>} */ (status("tenants"))[0].source, "trial")
  dispatcher.dispatchIpc("license:setKey", "DEMO-XXXX-XXXX-PRO")
  assert.equal(status("plan"), "pro")
  assert.throws(() => dispatcher.dispatchIpc("license:open", "checkout"), /Unexpected IPC channel/)
})

test("FV-48 has a fictional fleet and blocks backup start", () => {
  const { ipcHandlers, apiRoutes, storage } = getExecutableScenario("FV-48").loadFixture().install()
  const tenants = JSON.parse(storage.get("tenuvault_tenants") ?? "[]")
  assert.deepEqual(tenants.map((/** @type {{name: string}} */ tenant) => tenant.name),
    ["Demo Tenant A", "Demo Tenant B", "Demo Tenant C"])
  const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  assert.throws(() => dispatcher.dispatchApi({ path: "/api/backup/start", method: "POST" }), /Unexpected API route/)
})

test("CLI lists and validates all Batch 3 IDs", () => {
  const cli = (/** @type {string} */ command) =>
    execFileSync(process.execPath, ["cli.mjs", command], { cwd: videoRoot, encoding: "utf8" }).split("\n")
  const listed = cli("list")
  const validated = cli("validate")
  for (const id of ids) {
    assert.ok(listed.some(line => line.startsWith(id + "  ") && line.includes("(fixture)")))
    assert.ok(validated.includes(id + " valid"))
  }
})
