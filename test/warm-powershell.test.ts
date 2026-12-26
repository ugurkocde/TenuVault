import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, describe, expect, it } from "vitest"
import { warmPowerShell } from "./helpers/warm-powershell"

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", `${process.env.HOME}/.local/bin/pwsh`].find(existsSync)
const folder = mkdtempSync(join(tmpdir(), "tv-warm-powershell-"))
afterAll(() => rmSync(folder, { recursive: true, force: true }))
let hosts: Array<ReturnType<typeof warmPowerShell>> = []
afterEach(async () => { await Promise.all(hosts.map(host => host.close())); hosts = [] })
const open = (timeout?: number) => { const host = warmPowerShell(pwsh!, timeout); hosts.push(host); return host }
function script(name: string, text: string): string {
  const path = join(folder, `${name}.ps1`)
  writeFileSync(path, text)
  return path
}

it.runIf(Boolean(pwsh) && process.platform !== "win32")("starts PowerShell without writing a shared JIT startup profile", () => {
  const cache = mkdtempSync(join(folder, "cache-"))
  const result = spawnSync(pwsh!, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
    env: { ...process.env, XDG_CACHE_HOME: cache },
  })
  expect(result.status).toBe(0)
  const directory = join(cache, "powershell")
  const files = existsSync(directory) ? readdirSync(directory) : []
  expect(files.filter(file => file.startsWith("StartupProfileData-"))).toEqual([])
})

describe.runIf(Boolean(pwsh))("shared PowerShell process for tests", () => {
  it("passes arguments and input, and starts every script without the state of the one before", async () => {
    const powershell = open()
    const path = script("state", `param([string]$Name, [switch]$Loud)
      $before = "$global:Kept$(Get-Command Kept-Function -ErrorAction SilentlyContinue)$ErrorActionPreference"
      $global:Kept = "kept"; function global:Kept-Function {}; $global:ErrorActionPreference = "Stop"
      [Console]::Out.Write("$before|$Name|$Loud|$([Console]::In.ReadToEnd())|$PID")`)
    const first = (await powershell.run([path, "-Name", "one two", "-Loud"], "input")).split("|")
    const second = (await powershell.run([path])).split("|")
    expect(first.slice(0, 4)).toEqual(["Continue", "one two", "True", "input"])
    expect(second.slice(0, 4)).toEqual(["Continue", "", "False", ""])
    expect(second[4]).toBe(first[4])
  }, 30_000)

  it("preserves timestamps in parameters and stdin exactly", async () => {
    const path = script("timestamps", `param([string]$When)
      [Console]::Out.Write("$When|$([Console]::In.ReadToEnd())")`)
    const when = "2026-11-23T12:00:00Z"
    const stdin = "2026-11-23T13:00:00.123+01:00"
    expect(await open().run([path, "-When", when], stdin)).toBe(`${when}|${stdin}`)
  }, 30_000)

  it("fails the run of a failing script and goes on with the next", async () => {
    const powershell = open()
    await expect(powershell.run([script("throws", `throw "Busy"`)])).rejects.toThrow("Busy")
    expect(await powershell.run([script("works", `"fine"`)])).toBe("fine\n")
  }, 30_000)

  it("ends a stalled script at the deadline and runs the next one in a new process", async () => {
    const powershell = open(12_000)
    await expect(powershell.run([script("stalls", "Start-Sleep -Seconds 600")])).rejects.toThrow("did not finish within 12000 ms")
    expect(await powershell.run([script("after", `"fine"`)])).toBe("fine\n")
  }, 40_000)

  it("keeps a run apart from one that a timed out case left behind or starts late", async () => {
    const powershell = open()
    const slow = powershell.run([script("slow", `Start-Sleep -Seconds 2; "slow $PID"`)])
    const healthy = powershell.run([script("healthy", `Start-Sleep -Seconds 1; "healthy $PID"`)])
    const late = powershell.run([script("late", `"late $PID"`)])
    const answers = await Promise.all([slow, healthy, late])
    expect(answers.map(answer => answer.split(" ")[0])).toEqual(["slow", "healthy", "late"])
    expect(new Set(answers.map(answer => answer.split(" ")[1])).size).toBe(3)
  }, 40_000)

  it("closes while a script still runs and starts nothing afterwards", async () => {
    const powershell = open()
    const running = expect(powershell.run([script("sleeps", "Start-Sleep -Seconds 600")])).rejects.toThrow("The test file ended.")
    const closed = powershell.close()
    // A late call of a timed out case must not start a process that nothing ends.
    await expect(powershell.run([script("too-late", `"fine"`)])).rejects.toThrow("The test file ended.")
    await closed
    await running
    await expect(powershell.run([script("too-late", `"fine"`)])).rejects.toThrow("The test file ended.")
  }, 30_000)
})
