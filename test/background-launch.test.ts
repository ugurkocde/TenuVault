import * as fs from "node:fs/promises"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { BackgroundLaunch, launchAgent, WINDOWS_TASK } from "../src/main/backup/background-launch"

vi.mock("node:fs/promises", { spy: true })

const label = "com.tenuvault.desktop.background"
const executable = "/Applications/TenuVault.app/Contents/MacOS/TenuVault"
const active = { supported: true, installed: true, active: true }
const inactive = { supported: true, installed: false, active: false }
let root: string
let plist: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tv-background-"))
  plist = join(root, "Library", "LaunchAgents", `${label}.plist`)
})
afterEach(async () => rm(root, { recursive: true, force: true }))

it("uses the current Windows user, a login trigger and indefinite 15-minute repetition", () => {
  expect(WINDOWS_TASK).toContain("'TenuVault Background ' + $identity.User.Value")
  expect(WINDOWS_TASK).toContain("-LogonType Interactive -RunLevel Limited")
  expect(WINDOWS_TASK).toContain("-AtLogOn -User $identity.Name")
  expect(WINDOWS_TASK).toContain("-RepetitionInterval (New-TimeSpan -Minutes 15)")
  expect(WINDOWS_TASK).toContain("-Execute $AppPath -Argument '--scheduled-run'")
  expect(WINDOWS_TASK).toContain("-StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries")
  expect(WINDOWS_TASK).toContain("$existing.Actions.Execute -ieq $AppPath")
  expect(WINDOWS_TASK).not.toContain("-RepetitionDuration")
  expect(WINDOWS_TASK).not.toContain("-Password")
})

it("passes an escaped bundle path by argument and removes the agent after uninstall", () => {
  const agent = launchAgent('/Applications/A"$(x)&B.app/Contents/MacOS/A&B')
  expect(agent).toContain("<key>RunAtLoad</key><true/>")
  expect(agent).toContain("<key>StartInterval</key><integer>900</integer>")
  expect(agent).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>")
  expect(agent).toContain('<string>/Applications/A&quot;$(x)&amp;B.app</string>')
  expect(agent).toContain('/usr/bin/grep -Fxq -- &quot;$2&quot;')
  expect(agent).toContain('exec /usr/bin/open -n -g -j -a &quot;$1&quot; --args --scheduled-run')
  expect(agent).toContain('[ ! -d &quot;$1&quot; ]')
  expect(agent).toContain(`/bin/rm -f &quot;$HOME/Library/LaunchAgents/${label}.plist&quot;`)
  expect(agent).toContain(`/bin/launchctl bootout &quot;gui/$(/usr/bin/id -u)/${label}&quot;`)
})

function windows(current: "absent" | "stale" | "current") {
  const ops: string[] = []
  const exec = vi.fn(async (_command: string, args: string[]) => {
    const operation = args[args.indexOf("-Operation") + 1]!
    ops.push(operation)
    if (operation === "install") current = "current"
    if (operation === "remove") current = "absent"
    return { stdout: current }
  })
  const runner = new BackgroundLaunch({ platform: "win32", packaged: true, executable: "C:\\TenuVault.exe", data: root, home: root, exec })
  return { runner, ops }
}

it.each([[false, false], [true, false], [false, true]])("removes the task with preference %s and enabled schedules %s", async (preference, schedules) => {
  const { runner, ops } = windows("current")
  expect(await runner.reconcile(preference, schedules)).toEqual(inactive)
  expect(ops).toEqual(["status", "remove"])
})

it.each(["absent", "stale"] as const)("registers when the Windows task is %s with an enabled schedule and preference", async (state) => {
  const { runner, ops } = windows(state)
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["status", "install", "status"])
})

it.each([{ platform: "linux", packaged: true }, { platform: "win32", packaged: false }] as const)("leaves unsupported builds alone (%j)", async (build) => {
  const exec = vi.fn()
  const runner = new BackgroundLaunch({ ...build, executable, data: root, home: root, exec })
  expect(await runner.reconcile(true, true)).toEqual({ ...inactive, supported: false })
  expect(exec).not.toHaveBeenCalled()
})

function mac(loaded: string | null = null) {
  const exec = vi.fn(async (_command: string, args: string[]) => {
    if (args[0] === "print" && loaded === null) throw new Error("Could not find service")
    if (args[0] === "bootout") loaded = null
    if (args[0] === "bootstrap") loaded = await readFile(plist, "utf8")
    return { stdout: loaded ?? "" }
  })
  const runner = (path = executable) => new BackgroundLaunch({ platform: "darwin", packaged: true, executable: path, data: root, home: root, uid: 501, exec })
  return { runner, operations: () => exec.mock.calls.map(([, args]) => args[0]) }
}

it("replaces a legacy reopen helper and reloads when the executable moves", async () => {
  const old = launchAgent(executable).replace("--scheduled-run", "--hidden").replace("<integer>900", "<integer>300")
  await mkdir(dirname(plist), { recursive: true })
  await writeFile(plist, old)
  const { runner, operations } = mac(old)
  expect(await runner().reconcile(true, true)).toEqual(active)
  expect(await readFile(plist, "utf8")).toBe(launchAgent(executable))
  expect(await runner().reconcile(true, true)).toEqual(active)
  const moved = "/Applications/Tools/TenuVault.app/Contents/MacOS/TenuVault"
  expect(await runner(moved).reconcile(true, true)).toEqual(active)
  expect(await readFile(plist, "utf8")).toBe(launchAgent(moved))
  expect(operations().filter(op => op === "bootstrap")).toHaveLength(2)
  expect(await runner(moved).reconcile(false, true)).toEqual(inactive)
  await expect(readFile(plist)).rejects.toMatchObject({ code: "ENOENT" })
})

it("restores the previous agent when writing its replacement fails", async () => {
  const old = launchAgent(executable).replace("--scheduled-run", "--hidden")
  await mkdir(dirname(plist), { recursive: true })
  await writeFile(plist, old)
  const { runner, operations } = mac(old)
  using warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  const write = vi.mocked(fs.writeFile)
  write.mockRejectedValue(new Error("Could not write replacement"))
  try {
    expect(await runner().reconcile(true, true)).toMatchObject({ ...inactive, error: "Could not update background backups." })
  } finally {
    write.mockReset()
  }

  expect(warning).toHaveBeenCalledOnce()
  expect(await readFile(plist, "utf8")).toBe(old)
  expect(operations()).toEqual(["print", "bootout", "bootstrap"])
})

it("disables a direct-launch legacy job without booting out the live app", async () => {
  const { runner, operations } = mac(executable)
  using warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  expect(await runner().reconcile(true, true)).toMatchObject({ ...inactive, error: expect.stringContaining("Sign out and back in") })
  expect(warning).toHaveBeenCalledOnce()
  expect(operations()).toEqual(["print", "disable"])
})
