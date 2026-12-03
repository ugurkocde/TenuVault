import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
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
export const WINDOWS_TASK = `param([ValidateSet('status','install','remove')][string]$Operation, [string]$AppPath)
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'TenuVault Background ' + $identity.User.Value
$existing = Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq $name }
if ($Operation -eq 'status') {
  if (-not $existing) { 'absent' }
  elseif ($existing.State -ne 'Disabled' -and @($existing.Actions).Count -eq 1 -and $existing.Actions.Execute -ieq $AppPath -and $existing.Actions.Arguments -ceq '--scheduled-run') { 'current' }
  else { 'stale' }
  exit 0
}
if ($Operation -eq 'remove') { if ($existing) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }; exit 0 }
if (-not [System.IO.Path]::IsPathRooted($AppPath) -or -not (Test-Path -LiteralPath $AppPath)) { throw 'Invalid application path' }
$action = New-ScheduledTaskAction -Execute $AppPath -Argument '--scheduled-run'
$login = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$periodic = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger @($login,$periodic) -Principal $principal -Settings $settings -Force | Out-Null
`
interface Options { platform: NodeJS.Platform; packaged: boolean; executable: string; home: string; data: string; uid?: number; systemRoot?: string; exec?: (file: string, args: string[]) => Promise<{ stdout: string }> }
export class BackgroundLaunch {
  constructor(private readonly options: Options) {}
  private execute(file: string, args: string[]) { return (this.options.exec ?? ((command, params) => run(command, params, { timeout: 30_000, windowsHide: true })))(file, args) }
  get supported() { return this.options.packaged && ['win32', 'darwin'].includes(this.options.platform) }
  private get plist() { return join(this.options.home, 'Library', 'LaunchAgents', `${LABEL}.plist`) }
  private async windows(operation: string): Promise<string> {
    const script = join(this.options.data, 'background-launch.ps1')
    await mkdir(this.options.data, { recursive: true, mode: 0o700 })
    await writeFile(script, WINDOWS_TASK, { mode: 0o600 })
    const result = await this.execute(join(this.options.systemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Operation', operation, '-AppPath', this.options.executable])
    return result.stdout.trim()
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
        const current = await this.windows('status')
        if (desired && current !== 'current') await this.windows('install')
        if (!desired && current !== 'absent') await this.windows('remove')
      } else {
        await this.reconcileMac(desired)
      }
      return { ...status, installed: desired, active: desired }
    } catch (error) {
      console.warn('[background-backups] Could not update the operating system scheduler.', error)
      return { ...status, error: error instanceof LegacyAgentError ? error.message : 'Could not update background backups.' }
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
      if (desired) throw new LegacyAgentError('Sign out and back in to replace the older background agent, then retry.')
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

class LegacyAgentError extends Error {}
