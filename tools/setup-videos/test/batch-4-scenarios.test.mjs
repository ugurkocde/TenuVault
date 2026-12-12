import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { allowsVerticalCut, validateScenarioContract } from "../lib/contract.mjs"
import { createStrictFixtureDispatcher, repoRoot } from "../lib/electron-host.mjs"
import { scanTextForLeaks } from "../lib/redaction.mjs"
import { VIEW_SECONDS } from "../scenarios/batch-4-capture.mjs"
import { getExecutableScenario, listScenarios } from "../scenarios/registry.mjs"

const ids = [
  "FV-29", "FV-30", "FV-31", "FV-32", "FV-34", "FV-35", "FV-36",
  "FV-37", "FV-49", "FV-50", "FV-51", "FV-52", "FV-53",
]

test("scenario IDs and slugs are unique across the full registry", () => {
  const registry = listScenarios()
  assert.equal(new Set(registry.map(spec => spec.id)).size, registry.length)
  assert.equal(new Set(registry.map(spec => spec.slug)).size, registry.length)
  assert.equal(registry.some(spec => spec.id === "FV-33" && spec.mode === "fixture"), false)
})

for (const id of ids) {
  test(id + " validates as a horizontal, disclosed fixture walkthrough", () => {
    const { spec, appRoute, docsSurface, loadFixture } = getExecutableScenario(id)
    assert.deepEqual(validateScenarioContract(spec, { repoRoot }).errors, [])
    assert.equal(loadFixture().hash, appRoute)
    assert.ok(existsSync(join(repoRoot, docsSurface)))
    assert.equal(spec.mode, "fixture")
    assert.equal(spec.theme, "app-charcoal-coral")
    assert.deepEqual(spec.targetSeconds, [60, 120])
    const duration = spec.intro.durationSeconds + spec.outro.durationSeconds
      + spec.steps.reduce((total, step) => total + VIEW_SECONDS + (step.holdSeconds ?? 0), 0)
    assert.ok(duration >= spec.targetSeconds[0] && duration <= spec.targetSeconds[1], "planned reading time and holds")
    assert.match(spec.disclosure?.badgeText ?? "", /^Desktop demo · Simulated /)
    assert.match(spec.disclosure?.transcriptLine ?? "", /\bsimulated\b/i)
    assert.match(spec.disclosure?.transcriptLine ?? "", /\b(?:nothing was sent|no [a-z ]+ was sent)\b/i)
    assert.match(spec.disclosure?.transcriptLine ?? "", /\bwritten\b/i)
    assert.ok(spec.steps.every(step => step.resultProvenance === "fixture" && step.focus?.selector))
    assert.equal(spec.verticalCut, undefined)
    for (const internalOnly of [false, true]) assert.equal(allowsVerticalCut(id, spec.mode, internalOnly), false)
    assert.ok(spec.mandatoryMasks?.some(mask => mask.required && mask.id === "sidebar-tenant-identity"))
    for (const path of spec.sourceAnchors) assert.ok(existsSync(join(repoRoot, path)), path)
  })

  test(id + " uses leak-free source data and rejects unknown IPC and API", () => {
    const { spec, loadFixture } = getExecutableScenario(id)
    const paths = [
      `scenarios/${spec.slug}.mjs`,
      `lib/fixtures/${spec.fixture}.mjs`,
      "scenarios/batch-4-capture.mjs",
      "lib/fixtures/batch-4-read-only.mjs",
    ]
    for (const path of paths) {
      const file = readFileSync(join(repoRoot, "tools/setup-videos", path), "utf8")
      const findings = scanTextForLeaks(file).findings.filter(finding => {
        if (finding.kind === "guid") return !/^([a-f\d])\1{7}-(?:\1{4}-){3}\1{12}$/i.test(finding.match)
        if (finding.kind === "email") return !/\.example$/i.test(finding.match)
        return true
      })
      assert.deepEqual(findings, [], path)
      assert.doesNotMatch(file, /\b(?:subscriptionId\s*[:=]\s*["'][^"']+|\d{12}|\/(?:subscriptions|projects)\/[\w-]{8,})\b/i)
    }

    // Exercise the serialized installer, as Electron does, so a closure reference fails here.
    const bundle = loadFixture()
    const { ipcHandlers, apiRoutes } = /** @type {ReturnType<typeof bundle.install>} */ (
      new Function("return (" + bundle.install.toString() + ")()")()
    )
    const dispatcher = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
    const { tenantId } = bundle.replacements
    assert.ok(dispatcher.dispatchIpc("auth:accounts"))
    assert.ok(dispatcher.dispatchIpc("license:status"))
    assert.ok(dispatcher.dispatchIpc("services:status", tenantId))
    assert.ok(dispatcher.dispatchIpc("health:report", tenantId))
    assert.ok(dispatcher.dispatchIpc("backups:liveRuns"))
    assert.ok(dispatcher.dispatchIpc("updates:whatsNew"))
    assert.ok(dispatcher.dispatchIpc("proxy:pending"))
    assert.deepEqual(dispatcher.dispatchApi(request("/api/drift-scan", { action: "jobs" })), { jobs: [] })
    for (const action of ["native-jobs", "assess-jobs"]) {
      assert.deepEqual(dispatcher.dispatchApi(request("/api/frameworks", { action })), { jobs: [] })
    }
    assert.throws(() => dispatcher.dispatchIpc("unknown:batch4"), /Unexpected IPC channel/)
    assert.throws(() => dispatcher.dispatchApi(request("/api/unknown-batch4", {})), /Unexpected API route/)
    for (const blocked of [
      "backups:setScope", "feedback:send", "app:openExternal", "proxy:forget", "proxy:answer",
      "preferences:set", "pdfBranding:set", "pdfBranding:clear", "updates:install",
      "auth:reauthenticate", "auth:switchConnection", "storage:remove",
    ]) {
      assert.equal(Object.hasOwn(ipcHandlers, blocked), false, blocked)
    }
    assert.equal(Object.hasOwn(apiRoutes, "/api/backup/start"), false)
    assert.equal(Object.hasOwn(apiRoutes, "/api/backup/status"), false)
    assert.equal(Object.hasOwn(apiRoutes, "/api/tenant-metadata/save"), false)
  })
}

/** @param {string} path @param {Record<string, unknown>} body */
function request(path, body) {
  return { path, method: "POST", body: new TextEncoder().encode(JSON.stringify(body)) }
}

/** @param {string} id */
function setup(id) {
  const bundle = getExecutableScenario(id).loadFixture()
  const { ipcHandlers, apiRoutes } = bundle.install()
  const { dispatchApi, dispatchIpc, unexpectedCalls } = createStrictFixtureDispatcher(ipcHandlers, apiRoutes)
  const { tenantId } = bundle.replacements
  return {
    /** @param {string} path @param {string} action @param {Record<string, unknown>} [input] */
    post: (path, action, input = {}) => dispatchApi(request(path, { action, tenantId, ...input })),
    ipc: dispatchIpc.bind({ dispatchApi, dispatchIpc, unexpectedCalls }),
    accounts: /** @type {{tenantId: string}[]} */ (ipcHandlers["auth:accounts"]()),
    clock: Date.parse(bundle.clockSeed),
    unexpectedCalls,
  }
}

test("FV-29 supplies every overview read and a fresh, countable MSP drill-down", () => {
  const { post, accounts, clock, unexpectedCalls } = setup("FV-29")
  const [selected, ...others] = accounts
  const summary = /** @type {{ frameworks: Array<{ frameworkId: string, trend: unknown[], latest: {
    freshness: { assessedAt: string, stale: boolean }, score: { assessed: number, evaluated: number, coverage: number },
  } }> }} */ (post("/api/scores", "summary"))
  const [{ frameworkId, latest, trend }] = summary.frameworks
  assert.ok(clock - Date.parse(latest.freshness.assessedAt) >= 0)
  assert.ok(clock - Date.parse(latest.freshness.assessedAt) < 86_400_000)
  assert.equal(latest.freshness.stale, false)
  assert.deepEqual([latest.score.evaluated, latest.score.assessed, latest.score.coverage], [8, 10, 80])
  assert.equal(trend.length, 3)
  assert.ok(post("/api/hygiene", "list"))
  assert.ok(post("/api/standards", "list-customizations"))
  assert.ok(post("/api/standards", "list-adoptions"))
  const portfolio = /** @type {{ tenants: Array<{ tenantId: string, tenantName: string }> }} */ (
    post("/api/scores", "portfolio-summary", { targetTenants: others })
  )
  assert.deepEqual(portfolio.tenants.map(row => row.tenantName), ["Contoso Demo", "Fabrikam Inc", "Northwind Traders"])
  for (const { tenantId } of [selected, ...others]) {
    const result = /** @type {{ detail: { items: unknown[], score: { assessed: number } } }} */ (
      post("/api/scores", "detail", { tenantId, frameworkId })
    )
    assert.equal(result.detail.items.length, result.detail.score.assessed)
    assert.deepEqual(post("/api/frameworks", "workspace-load", { tenantId, frameworkId: "cis-benchmarks" }), { history: [] })
  }
  assert.deepEqual(unexpectedCalls, [])
})

test("FV-30 supplies the saved scan, classified findings and their separate detail read", () => {
  const { post } = setup("FV-30")
  const path = "/api/hygiene"
  const list = /** @type {{ scans: Array<{ counts: Record<string, number>, catalog: { state: string } }>,
    findings: Array<{ id: string, classification: string }> }} */ (post(path, "list"))
  assert.equal(list.scans[0].catalog.state, "checked")
  assert.deepEqual(list.scans[0].counts, { definite: 3, possible: 2 })
  for (const finding of list.findings) {
    const detail = /** @type {{ finding: { classification: string }, rule: unknown }} */ (post(path, "get", { findingId: finding.id }))
    assert.ok(detail.rule)
    assert.equal(detail.finding.classification, finding.classification)
  }
  assert.throws(() => post(path, "get", { findingId: "missing" }), /Unexpected demo hygiene action/)
  assert.throws(() => post(path, "acknowledge", { findingId: list.findings[0].id }), /Unexpected demo hygiene action/)
})

test("FV-31 has recorded reasons and both active and expired review dates", () => {
  const { post, clock } = setup("FV-31")
  const { customizations } = /** @type {{ customizations: Array<{ expiresAt: string, owner: string, reason: string, history: unknown[] }> }} */ (
    post("/api/standards", "list-customizations")
  )
  assert.equal(customizations.length, 2)
  assert.ok(customizations.every(record => record.owner && record.reason && record.history.length))
  assert.ok(customizations.some(record => Date.parse(record.expiresAt) > clock))
  assert.ok(customizations.some(record => Date.parse(record.expiresAt) < clock))
  assert.ok(post("/api/standards", "list-adoptions"))
  assert.ok(post("/api/hygiene", "list"))
  assert.throws(() => post("/api/standards", "create-customization"), /only reads/)
})

test("FV-32 loads immutable versions, overlays, review and the customer portfolio", () => {
  const { post, accounts } = setup("FV-32")
  const path = "/api/standards"
  const { standards } = /** @type {{ standards: Array<{ id: string, previousVersionId: string | null }> }} */ (post(path, "list-standards"))
  assert.equal(standards[0].previousVersionId, standards[1].id)
  assert.ok(post(path, "get-standard-diff", { fromId: standards[1].id, toId: standards[0].id }))
  const { adoptions } = /** @type {{ adoptions: Array<{ id: string }> }} */ (post(path, "list-adoptions"))
  const { id } = adoptions[0]
  assert.ok(post(path, "get-adoption", { id }))
  assert.ok(post(path, "standard-preview", { id }))
  const { tenants } = /** @type {{ tenants: Array<{ adoptions: Array<{ adoptedVersion: number | null }> }> }} */ (
    post(path, "portfolio-adoptions", { targetTenants: accounts.slice(1) })
  )
  assert.deepEqual(tenants.map(row => row.adoptions[0].adoptedVersion), [1, 2, null])
  for (const action of ["standard-configure", "standard-plan", "standard-change-apply"]) {
    assert.throws(() => post(path, action, { id }), /Unexpected demo standards action/)
  }
})

test("FV-34 supplies comparison, approval preview and saved read-back with apply blocked", () => {
  const { post } = setup("FV-34")
  const path = "/api/baseline-upgrades"
  assert.deepEqual(post(path, "sources"), { runs: [] })
  const { upgrades } = /** @type {{ upgrades: Array<{id: string, status: string}> }} */ (post(path, "list"))
  assert.deepEqual(upgrades.map(item => item.status), ["review", "change-set", "applied"])
  for (const { id, status } of upgrades) {
    const detail = /** @type {{ changeSets: Array<{ id: string, results: Record<string, {status: string}> }> }} */ (post(path, "get", { id }))
    if (status === "review") assert.equal(detail.changeSets.length, 0)
    if (status === "change-set") {
      const { id: changeSetId } = detail.changeSets[0]
      assert.ok(post(path, "change-preview", { id, changeSetId }))
      assert.throws(() => post(path, "change-apply", { id, changeSetId, confirm: true }), /Unexpected demo baseline upgrade action/)
    }
    if (status === "applied") assert.deepEqual(Object.values(detail.changeSets[0].results).map(item => item.status), ["verified"])
  }
})

test("FV-35 offers a metadata-only payload preview and a stored, simulated delivery", () => {
  const { post } = setup("FV-35")
  const path = "/api/health-review"
  const { endpoints } = /** @type {{ endpoints: Array<{ id: string, lastDelivery: { test: boolean } }> }} */ (post(path, "get-status"))
  const [endpoint] = endpoints
  assert.equal(endpoint.lastDelivery.test, true)
  assert.ok(post(path, "list-findings"))
  const { body } = /** @type {{ body: string }} */ (post(path, "preview-payload", { endpointId: endpoint.id }))
  const payload = JSON.parse(body)
  assert.deepEqual(payload.tenant, {})
  assert.equal(payload.findings.length, 4)
  assert.ok(payload.findings.every((/** @type {Record<string, unknown>} */ finding) =>
    Object.keys(finding).every(key => ["key", "check", "severity", "state", "firstSeenAt", "lastSeenAt", "evidenceAt"].includes(key))))
  assert.throws(() => post(path, "test-endpoint", { endpointId: endpoint.id }), /Unexpected demo health review action/)
})

for (const id of ["FV-36", "FV-37", "FV-49", "FV-50", "FV-51", "FV-52", "FV-53"]) {
  test(id + " supplies reads for all mounted Settings panels", () => {
    const { ipc, post, accounts } = setup(id)
    for (const channel of [
      "app:info", "preferences:get", "updates:status", "proxy:saved", "pdfBranding:get",
      "backupReader:status", "backups:settings", "backgroundLaunch:status", "diagnostics:status",
    ]) assert.ok(ipc(channel, accounts[0].tenantId), channel)
    assert.equal(ipc("auth:packConsentPlan", accounts[0].tenantId), null)
    for (const path of ["/api/restore-journal", "/api/restore-safety"]) assert.ok(post(path, "list"), path)
  })
}

test("Settings fixtures expose only their intended display data and local previews", () => {
  const branding = /** @type {{ branding: { logo: { dataUrl: string } } }} */ (setup("FV-36").ipc("pdfBranding:get"))
  assert.match(branding.branding.logo.dataUrl, /^data:image\/svg\+xml,/)
  assert.match(decodeURIComponent(branding.branding.logo.dataUrl), /Contoso Demo/)
  const updates = setup("FV-37")
  assert.deepEqual(updates.ipc("updates:check"), { state: "not-available" })
  assert.deepEqual(updates.ipc("updates:markWhatsNewSeen"), updates.ipc("updates:whatsNew"))
  assert.deepEqual(setup("FV-50").ipc("proxy:saved"), [{ proxy: "proxy.contoso.example", username: "Demo operator", saved: true }])
  const feedback = setup("FV-51")
  const snapshot = /** @type {{ id: string, preview: string, page: string }} */ (feedback.ipc("feedback:capture", "Settings"))
  assert.equal(snapshot.page, "Settings")
  assert.match(decodeURIComponent(snapshot.preview), /Demo screenshot/)
  feedback.ipc("feedback:discardCapture", snapshot.id)
  assert.throws(() => feedback.ipc("feedback:discardCapture", "other"), /Unknown demo feedback opening/)
  const reconnect = setup("FV-53")
  const stored = /** @type {{method: string}} */ (reconnect.ipc("auth:connection", reconnect.accounts[0].tenantId))
  assert.equal(stored.method, "ownApp")
  assert.throws(() => reconnect.ipc("auth:connection", "other"), /Unknown demo connection/)
  assert.match(getExecutableScenario("FV-53").spec.disclosure?.transcriptLine ?? "", /protected dev\/demo lane/)
})

test("FV-52 drives the running-to-completed task transition with a local delayed response", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { post } = setup("FV-52")
  const path = "/api/hygiene"
  const before = post(path, "list")
  assert.deepEqual(before, { scans: [], findings: [], rules: [], total: 0 })
  const pending = post(path, "scan")
  assert.deepEqual(post(path, "list"), before)
  assert.throws(() => post(path, "scan"), /Unexpected demo background task action/)
  t.mock.timers.tick(11_000)
  const completed = /** @type {{ scans: unknown[] }} */ (await pending)
  assert.equal(completed.scans.length, 1)
  assert.deepEqual(post(path, "list"), completed)
})
