import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// Both scripts run with plain Node, outside the app.
type Status = { context: string; state: string; description?: string; created_at?: string; creator?: { login: string } }
type Runner = {
  STATUS_CONTEXT: string
  newestNightly: (releases: Array<{ tag_name: string; prerelease: boolean; draft: boolean }>) => { tag_name: string } | null
  needsRun: (statuses: Status[], tag: string, now?: number) => boolean
  checkTargets: (targets: unknown, recover?: string) => void
  outcome: (code: number | null, output: string) => { state: string; text: string }
}
type Gate = { APP_SIGN_IN_CONTEXT: string; appSignInResult: (statuses: Status[], repository: string, sha: string) => { problem?: string; warning?: string } }
const runner = async () => (await import("../scripts/app-sign-in-e2e/nightly.mjs" as string)) as Runner
const gate = async () => (await import("../.github/scripts/nightly-verified.mjs" as string)) as Gate

const TAG = "v0.7.0-nightly.20261222100923"
const NOW = Date.parse("2026-12-22T12:00:00Z")
const windows = { name: "win", os: "windows", disposable: true, credentials: ["generated", "tpm", "managedIdentity"] }
const mac = { name: "mac", os: "macos", credentials: ["generated"] }
const release = (tag_name: string, prerelease = true, draft = false) => ({ tag_name, prerelease, draft })
const status = (state: string, overrides: Partial<Status> = {}): Status => ({
  context: "App sign-in end to end", state, description: `${TAG}: text`, created_at: "2026-12-22T11:30:00Z", creator: { login: "ugurkocde" }, ...overrides,
})

describe("which nightly the app sign-in test runs for", () => {
  it.skipIf(process.platform === "win32")("reaches installer validation in a fresh config folder", ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), "sign-in-nightly-"))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const config = join(home, "config.json")
    writeFileSync(config, JSON.stringify({ targets: [windows, mac] }))
    // The only executable on PATH is this offline stub. Missing assets stop the run before install.
    writeFileSync(join(home, "gh"), `#!/bin/sh
case "$2" in
  */releases*) echo '${JSON.stringify([{ ...release(TAG), assets: [] }])}' ;;
  */commits/${TAG}) echo '{"sha":"abc"}' ;;
  */commits/abc/statuses*) echo '[]' ;;
  */statuses/abc) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
    const run = spawnSync(process.execPath, ["scripts/app-sign-in-e2e/nightly.mjs", config], { env: { PATH: home }, encoding: "utf8" })
    expect(run.status).toBe(1)
    expect(run.stdout).toContain(`${TAG} does not have both installers.`)
  })

  it("only certifies a complete Windows and macOS configuration outside recovery", async () => {
    const { checkTargets } = await runner()
    expect(() => checkTargets([windows, mac])).not.toThrow()
    expect(() => checkTargets([windows])).toThrow("macos")
    expect(() => checkTargets([mac])).toThrow("windows")
    expect(() => checkTargets([{ ...windows, credentials: ["generated", "tpm"] }, mac])).toThrow("credentials")
    expect(() => checkTargets([{ ...windows, disposable: false }, mac])).toThrow("disposable")
    expect(() => checkTargets([windows, mac], "profile")).toThrow("recovery")
  })

  it("stops a direct run before accessing credentials or installing on a personal computer", ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), "sign-in-target-"))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const config = join(home, "config.json")
    writeFileSync(config, JSON.stringify({ targets: [{ ...windows, disposable: false }] }))
    const direct = (name: string) => spawnSync(process.execPath, ["scripts/app-sign-in-e2e/run.mjs", config, TAG, home, name], { encoding: "utf8" })
    expect(direct("win").stderr).toContain("Windows installation requires a disposable test computer.")
    expect(direct("unknown").stderr).toContain("No matching app sign-in target.")
  })

  it("takes the newest published nightly, whatever the order and version", async () => {
    const { newestNightly } = await runner()
    expect(newestNightly([release("v0.7.0"), release("v0.6.9-nightly.20261230000000", true, true), release("v0.7.0-nightly.20261220063535"), release(TAG), release("v0.7.0-nightly.20261221231126")])?.tag_name).toBe(TAG)
    expect(newestNightly([release("v0.7.0", false), release("v0.8.0-beta.1")])).toBeNull()
  })

  it("runs once per nightly, also when two share a commit", async () => {
    const { needsRun } = await runner()
    expect(needsRun([], TAG, NOW)).toBe(true)
    for (const state of ["success", "failure", "error"]) expect(needsRun([status(state)], TAG, NOW)).toBe(false)
    expect(needsRun([status("success", { description: "v0.7.0-nightly.20261221231126: text" })], TAG, NOW)).toBe(true)
    expect(needsRun([status("success", { context: "Nightly verification" })], TAG, NOW)).toBe(true)
  })

  it("starts again after a run that never recorded a result", async () => {
    const { needsRun } = await runner()
    expect(needsRun([status("pending")], TAG, NOW)).toBe(false)
    expect(needsRun([status("pending", { created_at: "2026-12-22T08:00:00Z" })], TAG, NOW)).toBe(true)
  })
})

describe("the public result of the app sign-in test", () => {
  const output = "ok   mac: installs (12 ms)\nFAIL mac: the administrator restores the policy (9 ms): secret detail\nFAIL windows: second (3 ms): more"
  it("names the failed check without its details", async () => {
    const { outcome } = await runner()
    expect(outcome(1, output)).toEqual({ state: "failure", text: "failed: mac: the administrator restores the policy and 1 more" })
  })

  it("requires the completion message as well as a clean exit and passing checks", async () => {
    const { outcome } = await runner()
    const checks = "ok   mac: installs (12 ms): 5 items\nok   windows: installs (1 ms)"
    expect(outcome(0, checks).state).toBe("failure")
    expect(outcome(0, checks + "\n\nApp sign-in works end to end.\n")).toEqual({ state: "success", text: "2 checks passed on Windows and macOS" })
    expect(outcome(0, "").state).toBe("failure")
    expect(outcome(0, output).state).toBe("failure")
    expect(outcome(null, "ok   mac: installs (12 ms)")).toEqual({ state: "failure", text: "the test did not finish" })
  })
})

describe("the stable gate and the app sign-in test", () => {
  const check = async (statuses: Status[]) => (await gate()).appSignInResult(statuses, "ugurkocde/TenuVault", "e111cf5629e8252e15e84340d36e9d40ea856b27")

  it("uses the status the runner writes", async () => {
    expect((await gate()).APP_SIGN_IN_CONTEXT).toBe((await runner()).STATUS_CONTEXT)
  })

  it("refuses a failure, passes a success and only warns without a result", async () => {
    expect(await check([status("success"), status("failure")])).toEqual({})
    expect((await check([status("failure"), status("success")])).problem).toContain("app sign-in test failed")
    expect((await check([])).warning).toContain("has no result")
    for (const state of ["pending", "error"]) expect((await check([status(state)])).warning).toContain(state)
  })

  it("ignores a result somebody else wrote", async () => {
    const result = await check([status("success", { creator: { login: "someone" } })])
    expect(result.warning).toContain("has no result")
  })
})
