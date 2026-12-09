import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { createStrictFixtureDispatcher } from "../lib/electron-host.mjs"
import { clientId, installManualBackup, storageAccountName, tenantId } from "../lib/fixtures/manual-backup.mjs"

const exec = promisify(execFile)
const { findVideoTools, startDisplay, startRecording } = createRequire(import.meta.url)("../lib/recorder.mjs")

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
