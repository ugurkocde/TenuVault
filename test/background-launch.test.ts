import * as fs from "node:fs/promises"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { BackgroundLaunch, launchAgent } from "../src/main/backup/background-launch"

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

const sid = "S-1-5-21-1234"
const task = `TenuVault Background ${sid}`
const windowsExe = 'C:\\Tést & "tools"\\TenuVault.exe'
const logon = `<LogonTrigger><UserId>${sid}</UserId></LogonTrigger>`
const timer = '<TimeTrigger><Repetition><Interval>PT15M</Interval></Repetition><StartBoundary>2020-01-01T00:00:00</StartBoundary></TimeTrigger>'
const taskDefinition = '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">' +
  `<Triggers>${logon}${timer}</Triggers>` +
  `<Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType></Principal></Principals>` +
  '<Settings><Enabled>true</Enabled></Settings><Actions Context="Author"><Exec>' +
  '<Command>"c:\\tÉST &amp; &quot;TOOLS&quot;\\tenuvault.exe"</Command>' +
  '<Arguments>--scheduled-run</Arguments></Exec></Actions></Task>'

function windows(definition: string | Buffer | null = null, listing = '"\\Another task","N/A","Ready"', account = 'host\\name, "user"') {
  const ops: string[] = []
  let file: string | undefined
  let installed: Buffer | undefined
  vi.mocked(fs.access).mockResolvedValueOnce(undefined)
  const exec = vi.fn(async (command: string, args: string[]) => {
    if (command === "D:\\Windows\\System32\\whoami.exe") {
      expect(args).toEqual(["/user", "/fo", "csv", "/nh"])
      return { stdout: `"${account.replaceAll('"', '""')}","${sid}"\r\n` }
    }
    expect(command).toBe("D:\\Windows\\System32\\schtasks.exe")
    if (args[1] === "/FO") {
      ops.push("list")
      expect(args).toEqual(["/Query", "/FO", "CSV", "/NH"])
      return { stdout: listing }
    }
    expect(args[2]).toBe(task)
    ops.push(args[0]!)
    switch (args[0]) {
      case "/Query":
        expect(args).toEqual(["/Query", "/TN", task, "/XML"])
        if (definition === null) throw new Error("Lokalisierter Abfragefehler")
        return { stdout: definition }
      case "/Create":
        file = args[4]!
        expect(args).toEqual(["/Create", "/TN", task, "/XML", file, "/F"])
        installed = await readFile(file)
        // Simulate bytes returned by an OEM console for path characters outside UTF-8.
        definition = Buffer.from(installed.toString("utf16le").slice(1), "latin1")
        break
      case "/Delete":
        expect(args).toEqual(["/Delete", "/TN", task, "/F"])
        definition = null
        break
      default:
        throw new Error(`Unexpected scheduler command ${args[0]}`)
    }
    return { stdout: "" }
  })
  const runner = new BackgroundLaunch({ platform: "win32", packaged: true, executable: windowsExe, data: root, home: root, systemRoot: "D:\\Windows", exec })
  return { runner, ops, exec, installed: () => ({ file: file!, bytes: installed! }) }
}

afterEach(() => vi.mocked(fs.access).mockReset())

it("writes UTF-16LE task XML and removes it and the legacy script", async () => {
  using _time = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 5, 23, 59, 12).getTime())
  const legacy = join(root, "background-launch.ps1")
  await writeFile(legacy, "legacy script")
  const { runner, ops, exec, installed } = windows()
  expect(await runner.reconcile(true, true)).toEqual(active)
  const { bytes, file } = installed()
  expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]))
  const definition = bytes.subarray(2).toString("utf16le")
  for (const fragment of [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `<LogonTrigger><UserId>${sid}</UserId></LogonTrigger>`,
    "<Repetition><Interval>PT15M</Interval></Repetition><StartBoundary>2026-12-06T00:00:12</StartBoundary>",
    `<UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>`,
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "<StartWhenAvailable>true</StartWhenAvailable>",
    "<Enabled>true</Enabled>",
    "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    '<Command>C:\\Tést &amp; &quot;tools&quot;\\TenuVault.exe</Command><Arguments>--scheduled-run</Arguments>',
  ]) expect(definition).toContain(fragment)
  expect(fs.writeFile).toHaveBeenCalledWith(file, bytes, { mode: 0o600 })
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  await expect(readFile(legacy)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["/Query", "list", "/Create", "/Query", "/Query"])
  expect(exec.mock.calls.every(([command]) => !command.toLowerCase().includes("powershell"))).toBe(true)
})

it("accepts a UTF-16LE XML query for a non-ASCII path with quotes and different casing", async () => {
  const { runner, ops } = windows(Buffer.from("\uFEFF" + taskDefinition, "utf16le"))
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["/Query"])
})

it.each([
  ["domain\\alice", "DOMAIN\\Alice", sid],
  ["domain\\alice", sid, "Domain\\Alice"],
  ['host\\name, "user"', "HOST\\Name, &quot;user&quot;", sid],
  [hostname() + "\\alice", "Alice", sid],
])("recognizes the current user when Windows resolves the task account (case %#)", async (account, trigger, principal) => {
  const definition = taskDefinition.replace(logon, logon.replace(sid, trigger))
    .replace(sid + "</UserId><LogonType>", principal + "</UserId><LogonType>")
  const { runner, ops } = windows(definition, undefined, account)
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["/Query"])
})

it("verifies the registered task after Windows resolves its logon SID to the current account", async () => {
  const { runner, ops, exec } = windows(null, undefined, "host\\alice")
  const execute = exec.getMockImplementation()!
  exec.mockImplementation(async (file, args) => {
    const result = await execute(file, args)
    if (args[0] !== "/Query" || args[1] !== "/TN") return result
    return { stdout: result.stdout.toString().replace(logon, logon.replace(sid, "HOST\\Alice")) }
  })
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["/Query", "list", "/Create", "/Query", "/Query"])
})

it.each([
  ["domain\\alice", "other\\alice"],
  ["domain\\alice", "alice"],
  ["domain\\alice", "domain\\bob"],
  ["domain\\alice", ""],
  ["domain\\a\uFFFD", "domain\\a\uFFFD"],
  ["domain\\a?", "domain\\a?"],
])("does not accept an ambiguous or different logon identity for %s (%s)", async (account, other) => {
  const { runner, ops } = windows(taskDefinition.replace(sid, other), undefined, account)
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["/Query", "/Create", "/Query"])
})

it("removes the XML after a failed task registration", async () => {
  using warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  const { runner, exec, installed } = windows()
  const execute = exec.getMockImplementation()!
  exec.mockImplementation(async (file, args) => {
    const output = await execute(file, args)
    if (args[0] === "/Create") throw new Error("Cannot register task")
    return output
  })
  expect(await runner.reconcile(true, true)).toEqual({ ...inactive, error: "Could not update background backups." })
  expect(warning.mock.calls[0]?.[1]).toEqual(new Error("Cannot register task"))
  await expect(readFile(installed().file)).rejects.toMatchObject({ code: "ENOENT" })
})

it.each([
  taskDefinition.replace("tenuvault.exe", "wrong.exe"),
  taskDefinition.replace("--scheduled-run", "--Scheduled-run"),
  taskDefinition.replace(">true<", ">false<"),
  taskDefinition.replace("</Exec>", "</Exec><ComHandler />"),
  taskDefinition.replace(logon + timer, ""),
  taskDefinition.replace(logon, ""),
  taskDefinition.replace(timer, ""),
  taskDefinition.replace("</LogonTrigger>", "<Enabled>0</Enabled></LogonTrigger>"),
  taskDefinition.replace("</TimeTrigger>", "<Enabled>false</Enabled></TimeTrigger>"),
  taskDefinition.replace("PT15M", "P1D"),
  taskDefinition.replace("</Repetition>", "<Duration>PT1H</Duration></Repetition>"),
  taskDefinition.replace("2020-01-01", "2099-01-01"),
  taskDefinition.replace("</TimeTrigger>", "<EndBoundary>2020-01-02T00:00:00</EndBoundary></TimeTrigger>"),
  taskDefinition.replace(sid, "S-1-5-21-5678"),
  taskDefinition.replace(`${sid}</UserId><LogonType>`, "S-1-5-21-5678</UserId><LogonType>"),
  taskDefinition.replace("InteractiveToken", "Password"),
  taskDefinition.replace("</Principal>", "<RunLevel>HighestAvailable</RunLevel></Principal>"),
  taskDefinition.replace('Context="Author"', 'Context="AnotherUser"'),
  "<Task>",
])("replaces a stale task", async definition => {
  const { runner, ops } = windows(definition)
  expect(await runner.reconcile(true, true)).toEqual(active)
  expect(ops).toEqual(["/Query", "/Create", "/Query"])
})

it.each([
  ["timer start and status", taskDefinition.replace(timer, "")],
  ["logon trigger account", taskDefinition.replace(sid, "other\\alice")],
  ["task account", taskDefinition.replace(sid + "</UserId><LogonType>", "other\\alice</UserId><LogonType>")],
])("reports an inactive schedule when the %s is still wrong after repair", async (field, stale) => {
  using _warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  const { runner, ops, exec } = windows(stale, undefined, "host\\alice")
  const execute = exec.getMockImplementation()!
  exec.mockImplementation(async (file, args) => {
    const output = await execute(file, args)
    return args[0] === "/Query" ? { stdout: stale } : output
  })
  expect(await runner.reconcile(true, true)).toEqual({ ...inactive, error: expect.stringContaining("Check the " + field + " in Task Scheduler") })
  expect(ops).toEqual(["/Query", "/Create", "/Query"])
})

it.each([[false, false], [true, false], [false, true]])("removes the task with preference %s and enabled schedules %s", async (preference, schedules) => {
  const { runner, ops } = windows(taskDefinition)
  expect(await runner.reconcile(preference, schedules)).toEqual(inactive)
  expect(await runner.reconcile(preference, schedules)).toEqual(inactive)
  expect(ops).toEqual(["/Query", "/Delete", "/Query", "list"])
})

it.each(["listing fails", "listing contains the task"])("reports a query failure when the %s", async failure => {
  using warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  const { runner, exec } = windows(null, `"\\${task}","N/A","Ready"`)
  if (failure === "listing fails") {
    const execute = exec.getMockImplementation()!
    exec.mockImplementation((file, args) => args[1] === "/FO" ? Promise.reject(new Error("Cannot list tasks")) : execute(file, args))
  }
  expect(await runner.reconcile(true, true)).toEqual({ ...inactive, error: "Could not update background backups." })
  expect(warning.mock.calls[0]?.[1]).toEqual(new Error(failure === "listing fails" ? "Cannot list tasks" : "Lokalisierter Abfragefehler"))
  expect(exec).toHaveBeenCalledTimes(3)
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
