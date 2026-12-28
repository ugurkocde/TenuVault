import { readdirSync, readFileSync } from "node:fs"
import { sep } from "node:path"
import { test, expect } from "vitest"

const exceptions = new Set([
  "backup-cancel-smoke.mjs", // Handles Debugger.paused events.
  "nightly-verification/app.mjs", // Tracks app exits and closes the browser over a second socket.
  "onboarding-shots.mjs", // Bounds each fetch and evaluates without awaiting main-process promises.
  "permission-wait-shots.mjs", // Same fetch and evaluation requirements as onboarding.
  "smoke.mjs", // Counts console events for render failures and unhandled rejections.
])

test("scripts share the DevTools WebSocket client", () => {
  const stale = new Set(exceptions)
  const problems: string[] = []
  for (const path of readdirSync("scripts", { recursive: true, encoding: "utf8" })) {
    const file = path.split(sep).join("/")
    if (file === "devtools-client.mjs" || !/\.[cm]?[jt]sx?$/.test(file)) continue
    if (!/\bnew\s+(?:globalThis\.)?WebSocket\s*\(/.test(readFileSync(`scripts/${file}`, "utf8"))) continue
    if (!stale.delete(file)) problems.push(`scripts/${file} opens a WebSocket. Import from scripts/devtools-client.mjs instead.`)
  }
  for (const file of stale) problems.push(`Remove the unused WebSocket exception for scripts/${file}.`)
  expect(problems).toEqual([])
})
