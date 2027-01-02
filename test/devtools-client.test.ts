import { readdirSync, readFileSync } from "node:fs"
import { sep } from "node:path"
import { test, expect } from "vitest"

const exceptions = new Set([
  "backup-cancel-smoke.mjs", // Connects once without polling and bounds the socket open and each command to 10 s.
  "nightly-verification/app.mjs", // Tracks app exits and closes the browser over a second socket.
  "onboarding-shots.mjs", // Bounds each fetch and evaluates without awaiting main-process promises.
  "permission-wait-shots.mjs", // Same fetch and evaluation requirements as onboarding.
  "smoke.mjs", // Needs raw protocol responses and bounds each fetch and the socket open.
])

test("scripts share the DevTools WebSocket client", () => {
  const stale = new Set(exceptions)
  const problems: string[] = []
  for (const path of readdirSync("scripts", { recursive: true, encoding: "utf8" })) {
    const file = path.split(sep).join("/")
    // The sign-in and nightly verification scripts install their own copies of Playwright.
    if (file.split("/").includes("node_modules")) continue
    if (file === "devtools-client.mjs" || !/\.[cm]?[jt]sx?$/.test(file)) continue
    if (!/\bnew\s+(?:globalThis\.)?WebSocket\s*\(/.test(readFileSync(`scripts/${file}`, "utf8"))) continue
    if (!stale.delete(file)) problems.push(`scripts/${file} opens a WebSocket. Import from scripts/devtools-client.mjs instead.`)
  }
  for (const file of stale) problems.push(`Remove the unused WebSocket exception for scripts/${file}.`)
  expect(problems).toEqual([])
})
