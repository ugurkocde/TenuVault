import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createSocket } from "node:dgram"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { promisify } from "node:util"
import { chromium } from "playwright"
import { assertExpectedCaptureText, watchCaptureState } from "../lib/capture-state.mjs"
import { validateScenarioContract } from "../lib/contract.mjs"
import {
  captureFixtureScenario, findVideoTools, MissingReadyEventError, openFixtureElectron, repoRoot,
} from "../lib/electron-host.mjs"
import { loadAlertDeliveriesFixture } from "../lib/fixtures/alert-deliveries.mjs"
import { MissingMandatoryMaskError } from "../lib/redaction.mjs"
import { sha256File } from "../lib/timeline-editor.mjs"
import { getExecutableScenario } from "../scenarios/registry.mjs"

/** @import { CaptureManifest } from "../types.ts" */
/** @import { FixtureBundle } from "../lib/electron-host.mjs" */
/** @import { Page } from "playwright" */

const exec = promisify(execFile)
const cli = join(repoRoot, "tools/setup-videos/cli.mjs")
const { startDisplay } = createRequire(import.meta.url)("../lib/recorder.mjs")
const blockedEgress = /Unexpected offline fixture calls: network https:\/\/example\.invalid/
const builtApp = existsSync(join(repoRoot, "out/main/index.js"))

test("the frame guard latches transient prompts and rejects unlisted dialogs", async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    for (const [markup, reason] of /** @type {const} */ ([
      ["<p>Sign in to back up or restore this tenant.</p>", /sign-in, trial, or license prompt/],
      ["<button>Start <strong>30 day</strong> free trial</button>", /sign-in, trial, or license prompt/],
      ['<div role="alertdialog" aria-label="Unexpected update">Restart</div>', /unlisted modal/],
    ])) {
      await page.goto("about:blank")
      await page.setContent('<div role="dialog" aria-label="Supported dialog">Expected</div>')
      const assertState = await watchCaptureState(page, ["Supported dialog"])
      await assertState()
      await page.evaluate(async html => {
        const prompt = document.createElement("section")
        prompt.innerHTML = html
        document.body.append(prompt)
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        prompt.remove()
      }, markup)
      await assert.rejects(assertState(), reason)
    }
  } finally {
    await browser.close()
  }
})

/** @param {import("node:test").TestContext} t */
function requireBuiltApp(t) {
  if (builtApp) return true
  assert.notEqual(process.env.TV_VIDEO_REQUIRE_BUILT_APP, "1", "Expected npm run build to produce out/main/index.js.")
  t.skip("Built app is absent. Run npm run build to exercise Electron capture isolation.")
  return false
}

/** @param {Page} page */
async function expectBlockedFetch(page) {
  // The app document's CSP blocks connect-src before the fixture can observe a request.
  // An allowed data document in the same confined Electron page reaches the fixture guard.
  await page.goto("data:text/html,<title>Offline egress probe</title>")
  const failure = await page.evaluate(async () => {
    try {
      await fetch("https://example.invalid/egress-probe", { signal: AbortSignal.timeout(3000) })
      return "Fetch unexpectedly completed"
    } catch (error) {
      return String(error)
    }
  })
  assert.match(failure, /^TypeError: Failed to fetch$/)
}

/** @param {FixtureBundle} fixture @param {number} tcpPort @param {number} udpPort */
function withSocketProbe(fixture, tcpPort, udpPort) {
  // The host serializes this installer and evaluates it in the confined Electron main process.
  const install = /** @type {FixtureBundle["install"]} */ (new Function(`
    const handlers = (${fixture.install.toString()})()
    handlers.apiRoutes["/test/egress"] = async () => {
      const net = process.getBuiltinModule("node:net")
      const dgram = process.getBuiltinModule("node:dgram")
      const tcp = new Promise(resolve => {
        const socket = net.createConnection({ host: "127.0.0.1", port: ${tcpPort} })
        socket.once("connect", () => { resolve("connected"); socket.destroy() })
        socket.once("error", error => resolve(error.code))
        socket.setTimeout(3000, () => { resolve("timeout"); socket.destroy() })
      })
      const udp = new Promise(resolve => {
        const socket = dgram.createSocket("udp4")
        function finish(code) {
          clearTimeout(timeout)
          resolve(code)
          socket.close()
        }
        const timeout = setTimeout(() => finish("timeout"), 3000)
        socket.once("error", error => finish(error.code))
        socket.send("probe", ${udpPort}, "127.0.0.1", error => finish(error?.code ?? "sent"))
      })
      return { tcp: await tcp, udp: await udp }
    }
    return handlers
  `))
  return { ...fixture, install }
}

test("built Electron blocks renderer fetches and direct TCP and UDP sockets", { timeout: 45_000 }, async t => {
  if (!requireBuiltApp(t)) return
  let tcpConnections = 0
  let udpPackets = 0
  const tcp = createServer(socket => { tcpConnections++; socket.destroy() })
  const udp = createSocket("udp4").on("message", () => { udpPackets++ })
  t.after(() => { tcp.close(); udp.close() })
  const listening = Promise.all([once(tcp, "listening"), once(udp, "listening")])
  tcp.listen(0, "127.0.0.1")
  udp.bind(0, "127.0.0.1")
  await listening
  const tcpAddress = tcp.address()
  assert.ok(tcpAddress && typeof tcpAddress === "object")
  const fixture = withSocketProbe(loadAlertDeliveriesFixture(), tcpAddress.port, udp.address().port)

  const display = await startDisplay()
  try {
    const host = await openFixtureElectron(display, fixture, t.signal)
    try {
      const response = await host.page.evaluate(async () => {
        const bridge = /** @type {{ api: (request: { path: string, method: string, headers: Record<string, string> }) => Promise<{ status: number, body: Uint8Array }> }} */ (
          Reflect.get(window, "tenuvault")
        )
        const result = await Promise.race([
          bridge.api({ path: "/test/egress", method: "GET", headers: {} }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Electron socket probe IPC timed out.")), 8000)),
        ])
        return { status: result.status, body: new TextDecoder().decode(result.body) }
      })
      assert.equal(response.status, 200, response.body)
      assert.deepEqual(JSON.parse(response.body), { tcp: "EACCES", udp: "EACCES" })
      assert.equal(tcpConnections, 0)
      assert.equal(udpPackets, 0)

      await expectBlockedFetch(host.page)
      await assert.rejects(host.assertNoUnexpectedCalls(), blockedEgress)
      await assert.rejects(host.close(), blockedEgress)
    } finally {
      // close() always shuts down the app, including when it reports the blocked fetch.
      await host.close().catch(error => assert.match(String(error), blockedEgress))
    }
  } finally {
    await display.stop()
  }
})

test("a real-main license push preserves the fixture session in the built app", { timeout: 45_000 }, async t => {
  if (!requireBuiltApp(t)) return
  const fixture = loadAlertDeliveriesFixture()
  // Exercise the same push channel as the application's delayed background refresh.
  const install = /** @type {FixtureBundle["install"]} */ (new Function(`
    const handlers = (${fixture.install.toString()})()
    handlers.apiRoutes["/test/license-push"] = () => {
      const { BrowserWindow } = process.getBuiltinModule("node:module").createRequire(process.cwd() + "/package.json")("electron")
      BrowserWindow.getAllWindows()[0].webContents.send("license:changed", { plan: null, hasKey: false, tenants: [] })
      return {}
    }
    return handlers
  `))
  const display = await startDisplay()
  try {
    const host = await openFixtureElectron(display, { ...fixture, install }, t.signal)
    try {
      await host.show()
      const received = await host.page.evaluate(async () => {
        /** @typedef {{ plan: string | null, tenants: Array<{ signedIn: boolean, entitled: boolean }> }} LicenseState */
        const { api, license } = /** @type {{
          api: (request: { path: string, method: string, headers: Record<string, string> }) => Promise<unknown>,
          license: { status: () => Promise<LicenseState>, onChanged: (listener: (value: LicenseState) => void) => () => void },
        }} */ (Reflect.get(window, "tenuvault"))
        const status = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Fixture license event was not delivered.")), 3000)
          const unsubscribe = license.onChanged(value => {
            unsubscribe()
            clearTimeout(timeout)
            resolve(value)
          })
        })
        await api({ path: "/test/license-push", method: "GET", headers: {} })
        const pushed = await status
        const requested = await license.status()
        return { pushed, requested }
      })
      assert.equal(received.requested.plan, "pro")
      assert.ok(received.requested.tenants.some(tenant => tenant.signedIn && tenant.entitled))
      assert.deepEqual(received.pushed, received.requested)
    } finally {
      await host.close()
    }
  } finally {
    await display.stop()
  }
})

test("blocked egress and missing DOM anchors leave no capture files", { timeout: 100_000 }, async t => {
  if (!requireBuiltApp(t)) return
  const root = await mkdtemp(join(tmpdir(), "tenuvault-capture-negative-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const { spec, loadFixture } = getExecutableScenario("FV-08")
  const [first, ...later] = spec.steps

  await t.test("an unexpected modal fails the recording without publishing a capture", async () => {
    const outputDir = join(root, "unexpected-modal")
    await assert.rejects(captureFixtureScenario({
      spec, fixture: loadFixture(), outputDir, signal: t.signal,
      runSteps: ({ page, step }) => step(first.id, undefined, async () => {
        await page.evaluate(() => {
          const dialog = document.createElement("div")
          dialog.setAttribute("role", "dialog")
          dialog.setAttribute("aria-label", "Unexpected update")
          dialog.textContent = "Restart now"
          document.body.append(dialog)
        })
      }),
    }), /Unexpected capture UI: unlisted modal/)
    assert.deepEqual(await readdir(outputDir), [])
  })

  await t.test("renderer fetch fails capture closed", async () => {
    const outputDir = join(root, "blocked-egress")
    await assert.rejects(captureFixtureScenario({
      spec, fixture: loadFixture(), outputDir, signal: t.signal,
      runSteps: ({ page }) => expectBlockedFetch(page),
    }), blockedEgress)
    assert.deepEqual(await readdir(outputDir), [])
  })
  await t.test("missing ready anchor fails capture closed", async () => {
    const outputDir = join(root, "missing-ready")
    const ready = { selector: '[data-testid="does-not-exist-anchor"]', timeoutMs: 1200 }
    await assert.rejects(captureFixtureScenario({
      spec: { ...spec, steps: [{ ...first, ready }, ...later] },
      fixture: loadFixture(), outputDir, signal: t.signal,
      runSteps: ({ step }) => step(first.id),
    }), MissingReadyEventError)
    assert.deepEqual(await readdir(outputDir), [])
  })
  await t.test("missing mandatory mask fails capture closed", async () => {
    const outputDir = join(root, "missing-mask")
    const mandatoryMasks = [{
      id: "missing-mandatory-mask", selector: '[data-testid="missing-mandatory-mask"]', required: true,
      reason: "Cover the fixture identity.",
    }]
    await assert.rejects(captureFixtureScenario({
      spec: { ...spec, mandatoryMasks, steps: [{ ...first, ready: { selector: "body", timeoutMs: 1200 }, focus: undefined }, ...later] },
      fixture: loadFixture(), outputDir, signal: t.signal,
      runSteps: ({ step }) => step(first.id),
    }), MissingMandatoryMaskError)
    assert.deepEqual(await readdir(outputDir), [])
  })
})

test("an interrupted CLI edit removes staging and lock files and can be retried", { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "tenuvault-cli-interrupt-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const captureDir = join(root, "capture")
  const outputDir = join(root, "publish")
  await Promise.all([mkdir(captureDir), mkdir(outputDir)])
  const sourceVideo = "fv-04-raw.mp4"
  const sourcePath = join(captureDir, sourceVideo)
  const captureManifestPath = join(captureDir, "capture-manifest.json")
  const { ffmpeg } = await findVideoTools()
  await exec(ffmpeg, [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30",
    "-frames:v", "60", "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", sourcePath,
  ], { signal: t.signal })
  const { spec } = getExecutableScenario("FV-04")
  assert.equal(spec.steps.length, 5)
  /** @type {CaptureManifest} */
  const manifest = {
    schemaVersion: 1, scenarioId: spec.id, mode: spec.mode, sourceVideo, sourceSha256: await sha256File(sourcePath),
    fps: 30, width: 1920, height: 1080, totalFrames: 60, capturedAt: "2025-01-01T00:00:00Z", toolVersions: {},
    appBuild: {
      packageVersion: "1.0.0", gitCommit: "a".repeat(40), gitDirty: false,
      mainEntrySha256: "2".repeat(64), preloadEntrySha256: "3".repeat(64),
      rendererIndexSha256: "4".repeat(64), rendererAssetsSha256: "5".repeat(64),
    },
    markers: spec.steps.map((step, index) => ({
      type: "ready", stepId: step.id, frame: index * 12, timeSeconds: index * 12 / 30, readyOk: true, spinnerCount: 0,
    })),
    stepCaptures: spec.steps.map((step, index) => ({
      stepId: step.id, readyFrame: index * 12, endFrame: (index + 1) * 12, readyVerified: true, spinnerCount: 0,
      focusRect: { x: 440, y: 180, width: 1060, height: 690 },
      resultProvenance: step.resultProvenance,
      masks: [...(spec.mandatoryMasks ?? []), ...(step.masks ?? [])].map((mask, maskIndex) => ({
        ...mask, fill: "#161514", rect: { x: 600, y: 230 + maskIndex * 50, width: 150, height: 30 },
      })),
    })),
  }
  await writeFile(captureManifestPath, JSON.stringify(manifest))
  const args = [cli, "edit", spec.id, "--manifest", captureManifestPath, "--out", outputDir, "--aspect", "16:9"]
  let stderr = ""
  const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"], signal: t.signal })
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk })
  const closed = once(child, "close")
  const lock = join(root, ".publish.tenuvault-export-lock")
  try {
    let staging
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline && child.exitCode === null) {
      const entries = existsSync(lock) ? await readdir(lock).catch(() => []) : []
      staging = entries.find(entry => existsSync(join(lock, entry, "source-capture")))
      if (staging) break
      await delay(5, undefined, { signal: t.signal })
    }
    assert.ok(staging, "Expected to observe raw staging beside the publish directory. " + stderr)
    assert.deepEqual(await readdir(outputDir), [])
    assert.equal(child.kill("SIGINT"), true)
    const [code, signal] = await closed
    assert.ok(signal === "SIGINT" || (typeof code === "number" && code !== 0), stderr)
    assert.deepEqual(await readdir(outputDir), [])
    assert.equal(existsSync(lock), false)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT")
    await closed
  }

  const { stdout } = await exec(process.execPath, args, { signal: t.signal })
  assert.match(stdout, /FV-04 16:9 exported \d+ frames/)
  const files = await readdir(outputDir)
  for (const suffix of [".mp4", ".vtt", ".srt", "-chapters.txt", "-timeline.json", "-transcript.md", "-poster.png"]) {
    assert.ok(files.includes(spec.slug + suffix), suffix)
    assert.ok((await stat(join(outputDir, spec.slug + suffix))).size > 0, suffix)
  }
  assert.equal((await readdir(join(outputDir, "boundaries"))).length, (spec.steps.length + 1) * 2)
  assert.ok(files.every(file => !file.startsWith(".tenuvault-")))
  await assert.rejects(exec(process.execPath, [cli, "verify", spec.id, "--dir", outputDir]), /Missing --manifest/)
})

test("CLI lists and validates the registry and refuses to record FV-01 without its tenant pin", async t => {
  const root = await mkdtemp(join(tmpdir(), "tenuvault-cli-registry-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const [listed, validated] = await Promise.all([
    exec(process.execPath, [cli, "list"]),
    exec(process.execPath, [cli, "validate"]),
  ])
  const ids = ["FV-01", "FV-02", "FV-03", "FV-04", "FV-05", "FV-06", "FV-07", "FV-08", "FV-11", "FV-12", "FV-13", "FV-17", "FV-18", "FV-19", "FV-20", "FV-21", "FV-22", "FV-23", "FV-26", "FV-27", "FV-28", "FV-29", "FV-30", "FV-31", "FV-32", "FV-34", "FV-35", "FV-36", "FV-37", "FV-38", "FV-39", "FV-40", "FV-43", "FV-44", "FV-45", "FV-46", "FV-47", "FV-48", "FV-49", "FV-50", "FV-51", "FV-52", "FV-53"]
  assert.deepEqual(listed.stdout.trim().split("\n").map(line => line.split(/\s+/)[0]), ids)
  assert.deepEqual(validated.stdout.trim().split("\n"), ids.map(id => id + " valid"))
  // The live runner checks AZURE_DEV_TENANT_ID before Linux, the display or any Azure CLI call.
  const env = { ...process.env }
  delete env.AZURE_DEV_TENANT_ID
  await assert.rejects(exec(process.execPath, [cli, "record", "FV-01", "--out", root], { env }), /Set AZURE_DEV_TENANT_ID/)
  await assert.rejects(exec(process.execPath, [cli, "record", "FV-04", "--out", root, "--rg", "other-rg"]), /apply only to live scenarios/)
  assert.deepEqual(await readdir(root), [])
})

test("a scenario exempts only the exact prompts it expects from the capture guard", () => {
  const offer = "Paste the license key from your email, or start a free trial. Try Pro free"
  assert.throws(() => assertExpectedCaptureText(offer), /sign-in, trial, or license prompt/)
  assert.doesNotThrow(() => assertExpectedCaptureText(offer, ["Try Pro free", "start a free trial"]))
  assert.throws(() => assertExpectedCaptureText(offer + " Upgrade to MSP", ["Try Pro free", "start a free trial"]), /license prompt/)
  assert.throws(() => assertExpectedCaptureText("Sign in to back up this tenant", ["Try Pro free"]), /sign-in/)
  const { spec } = getExecutableScenario("FV-28")
  assert.deepEqual(spec.expectedPrompts, ["Try Pro free", "start a free trial"])
  assert.equal(validateScenarioContract(spec).ok, true)
  assert.match(validateScenarioContract({ ...spec, expectedPrompts: ["License activated."] }).errors.join("\n"), /Expected prompts/)
  assert.match(validateScenarioContract({ ...spec, expectedPrompts: "Try Pro free" }).errors.join("\n"), /Expected prompts/)
})
