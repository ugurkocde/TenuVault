import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join, dirname, win32 } from 'node:path'
import { hostname } from 'node:os'
import { createHash } from 'node:crypto'
import { DOMParser, onErrorStopParsing, type Element } from '@xmldom/xmldom'
import type { BackgroundLaunchStatus } from "../../shared/ipc"

const run = promisify(execFile)

const LABEL = 'com.tenuvault.desktop.background'
const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
const plist = (args: string[]) => `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array><key>RunAtLoad</key><true/><key>StartInterval</key><integer>900</integer><key>LimitLoadToSessionType</key><string>Aqua</string></dict></plist>`
const bundleOf = (executable: string) => {
  const bundle = dirname(dirname(dirname(executable)))
  if (!bundle.endsWith('.app')) throw new Error('Background launch requires a macOS application bundle')
  return bundle
}
// Remove the plist before bootout, which can terminate the helper itself.
const OPEN_IF_NOT_RUNNING = `if [ ! -d "$1" ]; then
  /bin/rm -f "$HOME/Library/LaunchAgents/${LABEL}.plist"
  /bin/launchctl bootout "gui/$(/usr/bin/id -u)/${LABEL}"
  exit 0
fi
/bin/ps -U "$(/usr/bin/id -u)" -o comm= | /usr/bin/grep -Fxq -- "$2" || exec /usr/bin/open -n -g -j -a "$1" --args --scheduled-run`
export function launchAgent(executable: string): string {
  return plist(['/bin/sh', '-c', OPEN_IF_NOT_RUNNING, 'tenuvault-background', bundleOf(executable), executable])
}
const TASK_NAMESPACE = 'http://schemas.microsoft.com/windows/2004/02/mit/task'
const SCHEDULED_ARGUMENT = '--scheduled-run'
const launchFingerprint = (path: string) => 'TenuVault executable SHA-256: ' + createHash('sha256').update(path.toLowerCase()).digest('hex')

function taskXml(sid: string, executable: string): string {
  const start = new Date(Date.now() + 60_000)
  const localStart = new Date(start.getTime() - start.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="${TASK_NAMESPACE}">
  <RegistrationInfo><Description>${xml(launchFingerprint(executable))}</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><UserId>${xml(sid)}</UserId></LogonTrigger>
    <TimeTrigger><Repetition><Interval>PT15M</Interval></Repetition><StartBoundary>${xml(localStart)}</StartBoundary></TimeTrigger>
  </Triggers>
  <Principals><Principal id="CurrentUser">
    <UserId>${xml(sid)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="CurrentUser"><Exec><Command>${xml(executable)}</Command><Arguments>${SCHEDULED_ARGUMENT}</Arguments></Exec></Actions>
</Task>`
}

const child = (parent: Element | undefined | null, name: string) =>
  parent && Array.from(parent.children).find(element => element.localName === name && element.namespaceURI === TASK_NAMESPACE)

const field = (parent: Element | undefined | null, name: string) => child(parent, name)?.textContent?.trim()
const enabled = (parent: Element | undefined | null) => /^(true|1)$/i.test(field(parent, 'Enabled') ?? 'true')

function activeTrigger(trigger: Element | undefined | null, requireStart = false): boolean {
  if (!trigger || !enabled(trigger) || child(trigger, 'EndBoundary')) return false
  const start = field(trigger, 'StartBoundary')
  // A freshly installed timer starts at the next minute, in local time.
  return start === undefined ? !requireStart : Date.parse(start) <= Date.now() + 60_000
}

// Task Scheduler can export a resolved account name even when registered by SID.
// Only use names from the same whoami record, never a lossy console transcription.
function taskUserIds(sid: string, account: string): ReadonlySet<string> {
  const ids = new Set([sid.toLowerCase()])
  if (!/^[^\\?\uFFFD]+\\[^\\?\uFFFD]+$/.test(account)) return ids
  const qualified = account.toLowerCase()
  ids.add(qualified)
  const [authority, name] = qualified.split('\\')
  // An unqualified local name cannot identify a user from a different domain.
  if (name && authority === hostname().toLowerCase()) ids.add(name)
  return ids
}

function taskMismatch(definition: string, executable: string, userIds: ReadonlySet<string>): string | null {
  let task: Element | null
  try {
    task = new DOMParser({ onError: onErrorStopParsing })
      .parseFromString(definition, 'application/xml').documentElement
  } catch { return 'task XML' }
  if (task?.localName !== 'Task' || task.namespaceURI !== TASK_NAMESPACE) return 'task definition'
  const triggers = child(task, 'Triggers')
  const logon = child(triggers, 'LogonTrigger')
  const timer = child(triggers, 'TimeTrigger')
  const repetition = child(timer, 'Repetition')
  if (!enabled(child(task, 'Settings'))) return 'task status'
  if (!activeTrigger(logon)) return 'logon trigger'
  if (!userIds.has(field(logon, 'UserId')?.toLowerCase() ?? '')) return 'logon trigger account'
  if (!activeTrigger(timer, true)) return 'timer start and status'
  if (field(repetition, 'Interval') !== 'PT15M' || child(repetition, 'Duration')) return '15-minute repetition'

  const principal = child(child(task, 'Principals'), 'Principal')
  const actions = child(task, 'Actions')
  const context = actions?.getAttribute('Context')
  if (!userIds.has(field(principal, 'UserId')?.toLowerCase() ?? '')) return 'task account'
  if (field(principal, 'LogonType') !== 'InteractiveToken') return 'logon type'
  if ((field(principal, 'RunLevel') ?? 'LeastPrivilege') !== 'LeastPrivilege') return 'run level'
  if (context && context !== principal?.getAttribute('id')) return 'action context'
  const exec = child(actions, 'Exec')
  const command = child(exec, 'Command')?.textContent?.replace(/^"(.*)"$/, '$1')
  if (actions?.children.length !== 1 ||
      child(exec, 'Arguments')?.textContent !== SCHEDULED_ARGUMENT || !command) return 'launch action'
  if (command.toLowerCase() === executable.toLowerCase()) return null
  // OEM output can replace Unicode characters. Check the stored path fingerprint and match the surviving ASCII.
  if (!/[?\uFFFD]/.test(command) || child(child(task, 'RegistrationInfo'), 'Description')?.textContent !== launchFingerprint(executable)) return 'application path'
  const pattern = executable.split(/([^ -~]+)/u).map((part, index) =>
    index % 2 ? '[^/:]+?' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  ).join('')
  return new RegExp(`^${pattern}$`, 'iu').test(command) ? null : 'application path'
}

function windowsOutput(stdout: Buffer | string): string {
  if (typeof stdout === 'string') return stdout.replace(/^\uFEFF/, '')
  if (stdout[0] === 0xff && stdout[1] === 0xfe) return stdout.subarray(2).toString('utf16le')
  return stdout.toString('utf8').replace(/^\uFEFF/, '')
}

const csvField = '"((?:[^"]|"")*)"'

interface Options { platform: NodeJS.Platform; packaged: boolean; executable: string; home: string; data: string; uid?: number; systemRoot?: string; exec?: (file: string, args: string[]) => Promise<{ stdout: string | Buffer }> }
export class BackgroundLaunch {
  private readonly options: Options
  constructor(options: Options) {
    this.options = options
  }
  private async execute(file: string, args: string[]) {
    const { stdout } = await (this.options.exec ?? ((command, params) => run(command, params, { timeout: 30_000, windowsHide: true })))(file, args)
    return { stdout: stdout.toString() }
  }
  get supported() { return this.options.packaged && ['win32', 'darwin'].includes(this.options.platform) }
  private get plist() { return join(this.options.home, 'Library', 'LaunchAgents', `${LABEL}.plist`) }

  private async reconcileWindows(desired: boolean): Promise<void> {
    const { data, executable, systemRoot = 'C:\\Windows' } = this.options
    await rm(join(data, 'background-launch.ps1'), { force: true })
    if (!win32.isAbsolute(systemRoot) || win32.parse(systemRoot).root.length < 2) throw new Error('Invalid Windows system root')
    const execute = async (binary: string, args: string[]) => {
      const file = win32.join(systemRoot, 'System32', binary)
      const { stdout } = await (this.options.exec ?? ((command, params) => run(command, params, {
        encoding: 'buffer', timeout: 30_000, windowsHide: true
      })))(file, args)
      return windowsOutput(stdout)
    }
    const identity = await execute('whoami.exe', ['/user', '/fo', 'csv', '/nh'])
    const record = new RegExp(`^${csvField},${csvField}$`).exec(identity.trim())
    const sid = record?.[2]
    if (!sid || !/^S-1-[0-9-]+$/.test(sid)) throw new Error('Invalid Windows user SID')
    const name = `TenuVault Background ${sid}`
    const schtasks = (args: string[]) => execute('schtasks.exe', args)
    const query = () => schtasks(['/Query', '/TN', name, '/XML'])
    const definition = await query().catch(async error => {
      const listing = await schtasks(['/Query', '/FO', 'CSV', '/NH'])
      const firstColumn = new RegExp(`^${csvField},`)
      if (listing.split(/\r?\n/).some(line => firstColumn.exec(line)?.[1]?.toLowerCase() === `\\${name.toLowerCase()}`)) {
        throw error
      }
      return null
    })
    if (!desired) {
      if (definition !== null) await schtasks(['/Delete', '/TN', name, '/F'])
      return
    }
    const userIds = taskUserIds(sid, record?.[1]?.replaceAll('""', '"') ?? '')
    if (definition !== null && taskMismatch(definition, executable, userIds) === null) return

    if (!win32.isAbsolute(executable) || win32.parse(executable).root.length < 2) throw new Error('Invalid application path')
    await access(executable)
    await mkdir(data, { recursive: true, mode: 0o700 })
    const directory = await mkdtemp(join(data, 'background-task-'))
    const file = join(directory, 'task.xml')
    try {
      await writeFile(file, Buffer.from('\uFEFF' + taskXml(sid, executable), 'utf16le'), { mode: 0o600 })
      await schtasks(['/Create', '/TN', name, '/XML', file, '/F'])
      const installed = await query().catch(() => null)
      const mismatch = installed ? taskMismatch(installed, executable, userIds) : 'registration'
      if (mismatch) {
        throw new BackgroundLaunchError(`Could not verify the Windows background task. Check the ${mismatch} in Task Scheduler, then retry.`)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  private async service(): Promise<string | null> {
    try { return (await this.execute('/bin/launchctl', ['print', `gui/${this.options.uid}/${LABEL}`])).stdout }
    catch (error) { if (/Could not find service|No such process/i.test(String(error))) return null; throw error }
  }
  async reconcile(preference: boolean, hasSchedule: boolean): Promise<BackgroundLaunchStatus> {
    const status = { supported: this.supported, installed: false, active: false }
    if (!status.supported) return status
    const desired = preference && hasSchedule
    try {
      if (this.options.platform === 'win32') {
        await this.reconcileWindows(desired)
      } else {
        await this.reconcileMac(desired)
      }
      return { ...status, installed: desired, active: desired }
    } catch (error) {
      console.warn('[background-backups] Could not update the operating system scheduler.', error)
      return { ...status, error: error instanceof BackgroundLaunchError ? error.message : 'Could not update background backups.' }
    }
  }

  private async reconcileMac(desired: boolean): Promise<void> {
    const domain = `gui/${this.options.uid}`
    const target = `${domain}/${LABEL}`
    const service = await this.service()
    const previous = await readFile(this.plist, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    // A very old direct-launch agent owns the application process. Disable future
    // loads without unloading it, which could terminate a backup in this process.
    if (service !== null && !service.includes('/usr/bin/open')) {
      await this.execute('/bin/launchctl', ['disable', target])
      await rm(this.plist, { force: true })
      if (desired) throw new BackgroundLaunchError('Sign out and back in to replace the older background agent, then retry.')
      return
    }
    const next = desired ? launchAgent(this.options.executable) : null
    if (next !== null && previous === next && service?.includes('--scheduled-run') && service.includes(this.options.executable)) return
    if (service !== null) await this.execute('/bin/launchctl', ['bootout', target])
    if (next === null) {
      if (previous !== null) await rm(this.plist, { force: true })
      return
    }
    const bootstrap = () => this.execute('/bin/launchctl', ['bootstrap', domain, this.plist])
    try {
      await mkdir(dirname(this.plist), { recursive: true, mode: 0o700 })
      await writeFile(this.plist, next, { mode: 0o600 })
      await this.execute('/bin/launchctl', ['enable', target])
      // launchd can briefly refuse to bootstrap a label after bootout.
      await bootstrap().catch(async () => {
        await new Promise(resolve => setTimeout(resolve, 1_000))
        return bootstrap()
      })
    } catch (error) {
      if (previous !== null) {
        // If the write failed without changing the file, reload it even if it is unwritable.
        if (await readFile(this.plist, 'utf8').catch(() => null) !== previous) {
          await writeFile(this.plist, previous, { mode: 0o600 })
        }
        if (service !== null) await bootstrap().catch(() => undefined)
      } else {
        await rm(this.plist, { force: true })
      }
      throw error
    }
  }
}

class BackgroundLaunchError extends Error {}
