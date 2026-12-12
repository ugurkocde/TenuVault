import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import {
  ALLOWED_SYNTHETIC_DOMAINS,
  FLAGSHIP_VERTICAL_IDS,
  validateScenarioContract,
} from "../lib/contract.mjs"
import { scanTextForLeaks } from "../lib/redaction.mjs"

/** @import { LivePlanScenario } from "../scenarios/live-plan-batch-3-4.mjs" */

const repoRoot = resolve(import.meta.dirname, "../../..")
const cli = join(repoRoot, "tools/setup-videos/cli.mjs")
const batchIds = ["FV-14", "FV-15", "FV-16", "FV-17", "FV-19", "FV-24", "FV-25", "FV-33", "FV-41", "FV-42"]
const twoTenantIds = ["FV-16", "FV-33", "FV-41", "FV-42"]
const tenantEnvNames = {
  "lab-tenant-allowlist": "AZURE_DEV_TENANT_ID",
  "lab-tenant-denylist": "AZURE_FORBID_TENANT_ID",
}
const exec = promisify(execFile)

const plan = await readFile(join(repoRoot, "docs/feature-videos/PLAN.md"), "utf8")
const inventory = plan.split(/^## 3\./m)[1].split(/^## 4\./m)[0]
const verticalDecision = plan.split(/^5\. \*\*Optional 9:16 Vertical Cuts:/m)[1].split(/^6\./m)[0]
const planFlagshipIds = verticalDecision.match(/FV-\d{2}/g) ?? []
const scenarioPaths = await readdir(join(repoRoot, "tools/setup-videos/scenarios"))

/** @param {LivePlanScenario} spec */
function assertWritePlan(spec) {
  const { graphDependencies, requiresSubscription, proposedWrites, rollbackPlan, cleanupPlan, verificationPlan } = spec.livePlan
  assert.equal(requiresSubscription, spec.id === "FV-14")
  assert.ok(graphDependencies.length)
  for (const { method, apiVersion, path } of graphDependencies) {
    assert.equal(method, "GET")
    assert.equal(apiVersion, "beta")
    assert.match(path, /^\/[A-Za-z][A-Za-z0-9/{}$.-]*$/)
    assert.doesNotMatch(path, /^\/(?:beta|v1\.0)(?:\/|$)|\/\//i)
    assert.ok(path.split("/").every(part => part !== "." && part !== ".."))
  }
  for (const items of [proposedWrites, rollbackPlan, cleanupPlan, verificationPlan]) {
    assert.ok(Array.isArray(items) && items.length)
    assert.ok(items.every(item => typeof item === "string" && item.trim()))
  }
  assert.match(proposedWrites.join(" "), new RegExp(spec.id.replace("-", "") + "-<runId>", "i"))
  for (const recovery of [rollbackPlan, cleanupPlan]) {
    const text = recovery.join(" ")
    assert.match(text, /exact .*\bIDs?\b/i)
    assert.match(text, /journal/i)
    assert.match(text, /own(?:ed|ership)/i)
    assert.match(text, /halt.*inconclusive/i)
    assert.match(text, /never delete by display-name match alone/i)
  }
  assert.match(verificationPlan.join(" "), /exact .*\bIDs?\b/i)
}

/** @param {LivePlanScenario} spec */
function assertTenants(spec) {
  const roles = twoTenantIds.includes(spec.id) ? ["source", "target"] : ["lab"]
  assert.deepEqual(spec.liveTenants.slots, roles.map(role => ({
    role, allowlist: "lab-tenant-allowlist", denyList: "lab-tenant-denylist",
  })))
  for (const { allowlist, denyList } of spec.liveTenants.slots) {
    assert.equal(tenantEnvNames[allowlist], "AZURE_DEV_TENANT_ID")
    assert.equal(tenantEnvNames[denyList], "AZURE_FORBID_TENANT_ID")
  }
  assert.equal(spec.liveTenants.distinctSlots, roles.length === 2)
  assert.equal(spec.liveTenants.denyListPrecedence, true)
  assert.equal(spec.liveTenants.approverCount, spec.id === "FV-25" ? 2 : undefined)
  if (spec.id === "FV-33") {
    const writes = spec.livePlan.proposedWrites.join(" ")
    assert.match(writes, /dev lab source to a distinct disposable demo lab target/)
    assert.match(writes, /comma-separated allowlist/)
    assert.match(writes, /deny-list takes precedence/)
  }
}

/** @param {LivePlanScenario} spec */
function assertPrivacy(spec) {
  const serialized = JSON.stringify(spec)
  assert.deepEqual(scanTextForLeaks(serialized).findings, [])
  assert.doesNotMatch(serialized, /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)
  assert.doesNotMatch(serialized, /\b(?:op[e]nai|chatg[p]t|g[p]t(?:-[\w.-]+)?|cod[e]x|anthr[o]pic|cla[u]de|gem[i]ni|gro[k]|deep[s]eek|mistr[a]l|ll[a]ma|cop[i]lot)\b/i)
  for (const [email, domain] of serialized.matchAll(/[\w.+-]+@((?:[\w-]+\.)+[\w-]+)/g)) {
    assert.match(domain, /\.example$/i, email)
  }

  // Local source paths and Graph type casts can contain dotted names.
  const text = serialized.replace(JSON.stringify(spec.sourceAnchors), "[]")
    .replaceAll(/\/microsoft\.graph\.(?:group|win32LobApp)(?=[/"])/g, "/")
  for (const [domain] of text.matchAll(/\b(?:[a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]+\b/gi)) {
    const lower = domain.toLowerCase()
    assert.ok(lower.endsWith(".example") || ALLOWED_SYNTHETIC_DOMAINS.includes(lower), domain)
  }
}

test("Batch 3 and 4 manifests validate offline against the plan and refuse in-process capture", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline test attempted fetch") })
  const { SCENARIO_REGISTRY, findScenarioEntry, getExecutableScenario } = await import("../scenarios/registry.mjs")
  const ids = SCENARIO_REGISTRY.map(({ spec }) => spec.id)
  const slugs = SCENARIO_REGISTRY.map(({ spec }) => spec.slug)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(new Set(slugs).size, slugs.length)
  assert.deepEqual(ids, [...ids].sort())
  assert.equal(planFlagshipIds.length, 11)
  const expectedVertical = batchIds.filter(id => planFlagshipIds.includes(id))
  assert.deepEqual(expectedVertical, batchIds.filter(id => FLAGSHIP_VERTICAL_IDS.has(id)))
  assert.deepEqual(expectedVertical, ["FV-16", "FV-17", "FV-19"])
  assert.deepEqual(ids.filter(id => batchIds.includes(id) && findScenarioEntry(id)?.spec.verticalCut?.enabled), expectedVertical)

  for (const id of batchIds) {
    await t.test(id, async () => {
      const entry = findScenarioEntry(id)
      assert.ok(entry)
      const spec = /** @type {LivePlanScenario} */ (entry.spec)
      assert.ok(Object.keys(spec).includes("liveTenants"))
      const validation = validateScenarioContract(spec, { repoRoot })
      assert.deepEqual(validation.errors, [])
      assert.equal(validation.requiresSimulatedDisclosure, false)

      const scenarioFiles = scenarioPaths.filter(name => name.startsWith(id.toLowerCase() + "-"))
      assert.deepEqual(scenarioFiles, [spec.slug + ".mjs"])
      const { scenario } = await import("../scenarios/" + scenarioFiles[0])
      assert.equal(scenario, spec)
      assert.ok(existsSync(join(repoRoot, entry.docsSurface)))
      assert.equal(findScenarioEntry(spec.slug), entry)
      assert.ok(!Object.hasOwn(entry, "loadFixture"))
      assert.ok(!Object.hasOwn(entry, "runSteps"))
      assert.throws(() => getExecutableScenario(id), /planning-only/)
      assert.throws(() => getExecutableScenario(spec.slug), /planning-only/)

      const row = inventory.split("\n").find(line => line.startsWith("| **" + id + "** |"))
      assert.ok(row)
      const [, , , anchors, , , , duration] = row.split("|").map(cell => cell.trim())
      assert.match(duration, /^(?:60–120s|2–3 min)/)
      assert.deepEqual(spec.targetSeconds, duration.startsWith("60–120s") ? [60, 120] : [120, 180])
      const rowPaths = [...anchors.matchAll(/`([^`]+)`/g)].map(([, path]) => path)
      assert.ok(spec.sourceAnchors.some(anchor => rowPaths.includes(anchor)))
      for (const anchor of spec.sourceAnchors) assert.ok(existsSync(join(repoRoot, anchor)), anchor)

      assert.equal(spec.mode, ["FV-14", "FV-15"].includes(id) ? "hybrid" : "live")
      assert.equal(spec.liveRequired, true)
      assert.equal(spec.liveRequiredWrite, true)
      assert.ok(spec.steps.length >= 3 && spec.steps.length <= 5)
      assert.ok(spec.steps.every(step => step.resultProvenance === "live" && step.focus && step.ready))
      assert.ok(!Object.hasOwn(spec, "fixture"))
      assert.ok(!Object.hasOwn(spec, "disclosure"))
      const [first, ...others] = spec.steps
      const substituted = { ...spec, steps: [{ ...first, resultProvenance: "fixture" }, ...others] }
      assert.equal(validateScenarioContract(substituted, { repoRoot }).ok, false)
      assert.match(validateScenarioContract(substituted, { repoRoot }).errors.join("\n"), /live-required/i)

      assertWritePlan(spec)
      assertTenants(spec)
      assertPrivacy(spec)
      if (expectedVertical.includes(id)) {
        assert.deepEqual(spec.verticalCut?.canvas, { width: 1080, height: 1920 })
        assert.deepEqual(spec.verticalCut?.targetSeconds, [20, 45])
      } else {
        assert.equal(spec.verticalCut, undefined)
      }
    })
  }
  assert.equal(fetch.mock.callCount(), 0)
})

const offline = `
import { createRequire, syncBuiltinESMExports } from "node:module"
const require = createRequire(process.cwd() + "/offline-guard.mjs")
const deny = () => { throw new Error("Offline CLI attempted external I/O") }
globalThis.fetch = deny
require("node:net").Socket.prototype.connect = deny
require("node:dgram").Socket.prototype.send = deny
const subprocess = require("node:child_process")
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) subprocess[name] = deny
syncBuiltinESMExports()
`

test("CLI lists and validates all ten entries but refuses to record any of them", async t => {
  const out = await mkdtemp(join(tmpdir(), "video-planning-only-"))
  t.after(() => rm(out, { recursive: true, force: true }))
  /** @param {...string} args */
  const run = (...args) => exec(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(offline), cli, ...args],
    { cwd: repoRoot, env: {} })
  const { stdout: listed } = await run("list")
  const { stdout: valid } = await run("validate")
  for (const id of batchIds) {
    assert.match(listed, new RegExp("^" + id + "  ", "m"))
    assert.match(valid, new RegExp("^" + id + " valid$", "m"))
    await assert.rejects(run("record", id, "--out", out), { code: 1, message: new RegExp(id + " is planning-only") })
    assert.deepEqual(await readdir(out), [])
  }
})
