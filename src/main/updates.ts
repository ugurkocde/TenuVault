import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { app } from "electron"
import electronUpdater, { CancellationToken } from "electron-updater"
import type { UpdateStatus } from "../shared/ipc"
import type { KeyValueStore } from "./storage/secure-store"
import { RELEASE_FEED, ReleaseProvider } from "./update-provider"

const { autoUpdater } = electronUpdater
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
const INSTALL_ATTEMPT = "updates.installAttempt"

type PolicyName = "DisableAutoUpdate" | "DisableSetupDiagnostics" | "DisableLocalMcp"

/** Where macOS keeps the preferences that configuration profiles (MDM) enforce. Only root can write here. */
export const MANAGED_PREFERENCES = "/Library/Managed Preferences"

/**
 * True when a configuration profile sets <name> to true for com.tenuvault.desktop, for the whole
 * device or for this user. A value in the user's own defaults (`defaults write`) is not a policy:
 * any process of the user can write it, and a test run that was killed can leave one behind.
 */
export async function managedPreferenceEnabled(name: PolicyName, root = MANAGED_PREFERENCES, user = currentUser()): Promise<boolean> {
  const files = [join(root, "com.tenuvault.desktop.plist")]
  if (user) files.push(join(root, user, "com.tenuvault.desktop.plist"))
  for (const file of files) {
    try {
      // plutil reads XML and binary property lists, and fails unless the value is a boolean, the
      // documented type. By absolute path, like reg.exe below.
      const { stdout } = await promisify(execFile)("/usr/bin/plutil", ["-extract", name, "raw", "-expect", "bool", "-o", "-", file])
      if (stdout.trim() === "true") return true
    } catch {
      // No profile, or the profile does not set this key to a boolean.
    }
  }
  return false
}

function currentUser(): string | null {
  try {
    return userInfo().username || null
  } catch {
    return null
  }
}

/**
 * True when an administrator set a TenuVault policy for managed deployments:
 *   Windows: DWORD <name> = 1 under HKLM or HKCU\SOFTWARE\Policies\TenuVault
 *   macOS:   managed preference <name> = true for com.tenuvault.desktop, from a configuration profile
 */
export async function policyEnabled(name: PolicyName): Promise<boolean> {
  if (process.platform === "darwin") return managedPreferenceEnabled(name)
  if (process.platform !== "win32") return false
  // By absolute path, so a reg.exe earlier on PATH or in the working directory is never run.
  const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe")
  for (const hive of ["HKLM", "HKCU"]) {
    try {
      const { stdout } = await promisify(execFile)(reg, ["query", `${hive}\\SOFTWARE\\Policies\\TenuVault`, "/v", name])
      if (new RegExp(`${name}\\s+REG_DWORD\\s+0x0*1\\b`, "i").test(stdout)) return true
    } catch {
      // Key or value not present.
    }
  }
  return false
}

/** True when an administrator disabled automatic updates (DisableAutoUpdate) for managed deployments. */
export function updatesDisabledByPolicy(): Promise<boolean> {
  return policyEnabled("DisableAutoUpdate")
}

/** True when an administrator turned setup diagnostics off (DisableSetupDiagnostics): nothing is asked or sent. */
export function setupDiagnosticsDisabledByPolicy(): Promise<boolean> {
  return policyEnabled("DisableSetupDiagnostics")
}

/**
 * False for a Windows build that the setup program (NSIS) did not install, such as the per-machine
 * MSI: updates are setup programs, so updating it would install a second, per-user copy next to
 * it. Only the setup program places "Uninstall TenuVault.exe" beside the executable; the MSI
 * and a per-machine NSIS install share the Program Files location, so the path alone cannot tell.
 */
export function installedBySetup(execPath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return true
  return existsSync(join(dirname(execPath), `Uninstall ${basename(execPath, ".exe")}.exe`))
}

/**
 * On Windows, checks the downloaded setup program's signature again right before it runs: it
 * waited in a folder the user can write to, and a per-machine install runs it elevated. Uses the
 * check electron-updater ran after the download (publisherName from app-update.yml). Returns
 * why the check failed, or null.
 */
async function stagedSetupRejected(): Promise<string | null> {
  if (process.platform !== "win32") return null
  // Both exist on electron-updater's NsisUpdater, but are not part of its public typings.
  const updater = autoUpdater as unknown as { installerPath: string | null; verifySignature(file: string): Promise<string | null> }
  // Without a file quitAndInstall reports the error itself.
  if (!updater.installerPath) return null
  let timer: NodeJS.Timeout | undefined
  // The check runs PowerShell; a hang would otherwise hold a quit (or a Windows shutdown) forever.
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("the signature check did not finish in time"), SIGNATURE_CHECK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([updater.verifySignature(updater.installerPath), timeout])
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    clearTimeout(timer)
  }
}

/** How long the signature check of a staged update may take before the update is refused. */
export const SIGNATURE_CHECK_TIMEOUT_MS = 30_000

/** Nightly builds carry versions such as 0.1.1-nightly.20260926181500 (earlier ones 0.1.1-nightly.20260926.42). */
export function isNightly(version: string): boolean {
  return /-nightly\.\d{8}(\d{6}|\.\d+)$/.test(version)
}

/** Downloads updates from the public GitHub releases in the background; installs on quit or restart. */
export class Updates {
  private status: UpdateStatus = { state: "idle" }
  private timer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  // Bumped when the channel changes, so a check still running for the previous channel is recognised.
  private generation = 0
  private checking: { generation: number; done: Promise<void> } | null = null
  private downloading: { generation: number; token: CancellationToken; done: Promise<void> } | null = null
  private previousInstall: UpdateStatus["previousInstall"]

  /** Answers authentication challenges of update checks and downloads, such as a proxy that asks for a sign-in. */
  onLogin(listener: (authInfo: Electron.AuthInfo, callback: (username?: string, password?: string) => void) => void): void {
    // Empty credentials cancel the challenge, as calling Electron's callback without any does.
    autoUpdater.on("login", (authInfo, callback) => listener(authInfo, (username, password) => callback(username ?? "", password ?? "")))
  }

  constructor(private readonly notify: (status: UpdateStatus) => void, private readonly store?: KeyValueStore) {
    if (typeof __TV_LAB_BUILD__ !== "undefined" && __TV_LAB_BUILD__) {
      this.status = { state: "disabled" }
      return
    }
    // Downloads start from update-available, only for a check of the current channel.
    autoUpdater.autoDownload = false
    // Only install the selected channel's ready update. On macOS this also keeps Squirrel
    // from staging an update before the user has finished choosing the channel.
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.logger = null
    // The GitHub feed of app-update.yml, but nightly checks also offer a newer stable release.
    autoUpdater.setFeedURL({ ...RELEASE_FEED, provider: "custom", updateProvider: ReleaseProvider })
    autoUpdater.on("checking-for-update", () => {
      if (this.currentActivity()) this.set({ state: "checking" })
    })
    autoUpdater.on("update-not-available", () => {
      if (this.currentActivity()) this.set({ state: "not-available" })
    })
    autoUpdater.on("download-progress", (p) => {
      if (this.currentActivity()) this.set({ state: "downloading", version: this.version, percent: Math.round(p.percent) })
    })
    autoUpdater.on("update-available", (info) => {
      // electron-updater emits this before returning the check, so this.checking is still the check.
      if (!this.enabled || this.checking?.generation !== this.generation) return
      this.version = info.version
      this.set({ state: "downloading", version: info.version, percent: 0 })
      const download = { generation: this.generation, token: new CancellationToken(), done: Promise.resolve() }
      this.downloading = download
      download.done = Promise.resolve()
        .then(async () => { await autoUpdater.downloadUpdate(download.token) })
        .catch((error: unknown) => {
          // Most failures already emitted an error. A rejected request alone must
          // also leave the downloading state so the user can retry.
          if (this.downloading === download && !download.token.cancelled && this.status.state === "downloading") this.failed(error)
        })
        .finally(() => {
          if (this.downloading === download) this.downloading = null
        })
    })
    autoUpdater.on("update-downloaded", (info) => {
      if (this.currentActivity()) this.set({ state: "ready", version: info.version })
    })
    autoUpdater.on("error", (error) => this.failed(error))
    app.on("before-quit", (event) => {
      if (!this.enabled || this.status.state !== "ready") return
      event.preventDefault()
      void this.install(true)
    })
  }

  private version = ""
  private enabled = false
  private nightly: boolean | null = null

  current(): UpdateStatus {
    return this.previousInstall ? { ...this.status, previousInstall: this.previousInstall } : this.status
  }

  // Only an interactive packaged launch configures updates. A scheduler process
  // must not consume this record. Match the original version, not semver order:
  // returning from nightly to stable can deliberately install an older version.
  private readInstallAttempt(): void {
    if (!this.store) return
    try {
      const saved = this.store.get(INSTALL_ATTEMPT)
      if (!saved) return
      this.store.delete(INSTALL_ATTEMPT)
      const attempt: Partial<NonNullable<UpdateStatus["previousInstall"]>> | null = JSON.parse(saved)
      if (attempt?.runningVersion === app.getVersion() && typeof attempt.version === "string" &&
          attempt.version !== attempt.runningVersion && typeof attempt.onQuit === "boolean") {
        const { runningVersion, version, onQuit } = attempt
        this.previousInstall = { runningVersion, version, onQuit }
      }
    } catch {
      // Feedback is best effort. A damaged record must not block startup or updates.
    }
  }

  private failed(error: unknown): void {
    if (!this.currentActivity()) return
    const status = this.status
    const phase = status.state === "installing" ? "install" : status.state === "downloading" ? "download" : undefined
    this.set({ state: "error", phase, message: error instanceof Error ? error.message : String(error) })
    // A user who chose Quit still expects the app to close after a failed install.
    if (status.state === "installing" && status.onQuit) app.quit()
  }

  /** Starts or stops background checks and picks the release channel. Development builds never update. */
  configure(enabled: boolean, nightly: boolean): void {
    if (this.nightly === null && enabled && app.isPackaged) this.readInstallAttempt()
    const channelChanged = this.nightly !== null && nightly !== this.nightly
    if (!enabled || channelChanged) this.previousInstall = undefined
    this.useChannel(nightly)
    if (this.timer) clearInterval(this.timer)
    if (this.startupTimer) clearTimeout(this.startupTimer)
    this.timer = null
    this.startupTimer = null
    this.enabled = enabled && app.isPackaged
    if (!this.enabled) {
      // Turning updates off also stops a download already running, like a
      // channel change does; it must not keep downloading for the session.
      this.downloading?.token.cancel()
      this.set({ state: "disabled" })
      return
    }
    if (this.status.state === "disabled") this.set({ state: "idle" })
    // A check still running for the previous channel is followed right away by one for this channel.
    if (channelChanged) void this.check()
    else this.startupTimer = setTimeout(() => void this.check(), 15 * 1000)
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS)
  }

  async check(): Promise<UpdateStatus> {
    // electron-updater hands out a running check again, even one for the previous channel, so
    // that one has to settle before this channel is checked.
    while ((this.checking && this.checking.generation !== this.generation) ||
           (this.downloading && this.downloading.generation !== this.generation)) {
      await Promise.all([this.checking?.done, this.downloading?.done])
    }
    if (!this.enabled || this.status.state === "ready" || this.status.state === "installing" || this.downloading) return this.current()
    if (!this.checking) {
      const generation = this.generation
      const checking = { generation, done: Promise.resolve().then(() => this.run(generation)) }
      this.checking = checking
      void checking.done.finally(() => {
        if (this.checking === checking) this.checking = null
      })
    }
    await this.checking.done
    return this.current()
  }

  private async run(generation: number): Promise<void> {
    if (!this.enabled || generation !== this.generation) return
    try {
      await autoUpdater.checkForUpdates()
    } catch (error) {
      if (generation === this.generation && this.status.state !== "error") this.failed(error)
    }
  }

  /** True when the installer was started. Only the next launch can confirm the installed version. */
  async install(onQuit = false): Promise<boolean> {
    if (!this.enabled || this.status.state !== "ready") return false
    const installing: UpdateStatus = { state: "installing", version: this.status.version, onQuit }
    this.set(installing)
    const generation = this.generation
    const rejected = await stagedSetupRejected()
    // Updates may have been turned off while the check ran; then nothing is installed.
    if (!this.enabled || this.current().state !== "installing" || generation !== this.generation) {
      if (onQuit && this.current().state !== "error") app.quit()
      return false
    }
    if (rejected === null || onQuit) {
      try {
        this.store?.set(INSTALL_ATTEMPT, JSON.stringify({ runningVersion: app.getVersion(), version: installing.version, onQuit }))
      } catch {
        // A storage failure must not prevent a verified update.
      }
    }
    if (rejected !== null) {
      this.failed(new Error(rejected))
      return false
    }
    try {
      // Assisted NSIS honors --force-run only in silent mode. Squirrel uses
      // autoRunAppAfterInstall instead and must finish staging before we quit.
      autoUpdater.autoRunAppAfterInstall = !onQuit
      if (process.platform === "darwin") autoUpdater.quitAndInstall()
      else autoUpdater.quitAndInstall(true, !onQuit)
    } catch (error) {
      this.failed(error)
    }
    return this.current().state === "installing"
  }

  /**
   * Nightly follows the nightly feed (nightly.yml on prereleases), stable only stable releases
   * (latest.yml). A nightly install returning to stable may install the current stable even
   * when it is older. Stable installs and ordinary nightly updates never downgrade.
   */
  private useChannel(nightly: boolean): void {
    if (nightly === this.nightly) return
    this.nightly = nightly
    this.generation++
    this.downloading?.token.cancel()
    autoUpdater.channel = nightly ? "nightly" : "latest"
    autoUpdater.allowPrerelease = nightly
    // Setting a channel also allows downgrades.
    autoUpdater.allowDowngrade = !nightly && isNightly(app.getVersion())
    // A ready or partially downloaded update from the other channel must never install.
    this.set({ state: "idle" })
  }

  private currentActivity(): boolean {
    return this.enabled &&
      (!this.checking || this.checking.generation === this.generation) &&
      (!this.downloading || this.downloading.generation === this.generation)
  }

  private set(status: UpdateStatus): void {
    // Events from a check that was running when updates were turned off are ignored.
    if (!this.enabled && status.state !== "disabled") return
    this.status = status
    this.notify(this.current())
  }
}
