/**
 * A computer the app sign-in test runs the app on, reached over SSH. The harness, the Microsoft
 * login page and every credential stay here: the app's DevTools port and the address its sign-in
 * returns to are forwarded.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { assert } from "../nightly-verification/app.mjs"

const quiet = (text) => text.split("\n").filter((line) => !line.startsWith("**")).join("\n").trim()

export class Target {
  /** config: { name, os: "windows" | "macos", destination, ssh: [ssh options], folder, credentials } */
  constructor(config) {
    this.config = config
    this.control = mkdtempSync(join(tmpdir(), "tve2e-"))
    this.options = [...config.ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "-o", `ControlPath=${join(this.control, "c")}`]
    execFileSync("ssh", [...this.options, "-o", "ControlMaster=yes", "-o", "ControlPersist=yes", "-fN", config.destination], { stdio: "ignore", timeout: 60_000 })
  }

  get windows() {
    return this.config.os === "windows"
  }

  /** A path in the test's own folder on the computer. */
  path(...parts) {
    return [this.config.folder, ...parts].join(this.windows ? "\\" : "/")
  }

  ssh(command, { timeout = 120_000, input } = {}) {
    const result = spawnSync("ssh", [...this.options, this.config.destination, command], { encoding: "utf8", timeout, input, maxBuffer: 32e6 })
    assert(result.status === 0, `A command on ${this.config.name} failed (${result.status ?? result.error?.code}): ${quiet(`${result.stderr}\n${result.stdout}`).slice(-1200)}`)
    return quiet(result.stdout)
  }

  /** Runs a script: PowerShell on Windows, bash on macOS. */
  script(text, options) {
    if (!this.windows) return this.ssh("bash -s", { ...options, input: `set -euo pipefail\n${text}` })
    const name = `run-${Math.random().toString(36).slice(2)}.ps1`
    const local = join(this.control, name)
    writeFileSync(local, `$ErrorActionPreference = "Stop"\n$ProgressPreference = "SilentlyContinue"\n${text}\n`)
    this.copy(local, name)
    try {
      return this.ssh(`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${this.path(name)}"`, options)
    } finally {
      rmSync(local, { force: true })
      spawnSync("ssh", [...this.options, this.config.destination, `del "${this.path(name)}"`], { stdio: "ignore", timeout: 30_000 })
    }
  }

  prepareFolder() {
    this.ssh(this.windows ? `if not exist "${this.config.folder}" mkdir "${this.config.folder}"` : `mkdir -p '${this.config.folder}'`)
  }

  copy(local, name = basename(local)) {
    execFileSync("scp", ["-q", ...this.options, local, `${this.config.destination}:${this.path(name).replaceAll("\\", "/")}`], { stdio: ["ignore", "ignore", "pipe"], timeout: 1_800_000 })
  }

  /** Forwards a port of this computer to the same port of the target. */
  forward(port) {
    execFileSync("ssh", [...this.options, "-O", "forward", "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, this.config.destination], { stdio: "ignore", timeout: 30_000 })
  }

  unforward(port) {
    spawnSync("ssh", [...this.options, "-O", "cancel", "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, this.config.destination], { stdio: "ignore", timeout: 30_000 })
  }

  /** Starts the app for launch() of the nightly harness. */
  start = (appPath, args, port) => {
    this.forward(port)
    const profile = args.find((arg) => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)
    // The harness reads English text, whatever language the computer uses.
    const all = [...args, "--lang=en-US", ...(this.windows ? [] : ["--use-mock-keychain", "-AppleLanguages", "(en)"])]
    const command = this.windows
      ? `"${appPath}" ${all.map((arg) => `"${arg}"`).join(" ")}`
      // Documents is private to apps the user starts, so backups go to a home folder of the test.
      : `ELECTRON_ENABLE_LOGGING=1 CFFIXED_USER_HOME='${this.path("home")}' '${appPath}' ${all.map((arg) => `'${arg}'`).join(" ")}`
    const child = spawn("ssh", [...this.options, this.config.destination, command], { stdio: ["ignore", "pipe", "pipe"] })
    child.once("exit", () => this.unforward(port))
    return { child, kill: () => { this.endApp(profile); child.kill() } }
  }

  /** Ends only the app that uses the test's profile. */
  endApp(profile) {
    try {
      if (this.windows) this.script(`Get-CimInstance Win32_Process -Filter "Name='TenuVault.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`)
      else this.ssh(`pkill -f -- '${profile}' || true`)
    } catch { /* Nothing was running. */ }
  }

  /**
   * Removes the backups of earlier runs, which a new profile cannot read. On macOS they are in the
   * test's own home folder. On Windows they are in the account's Documents, so only a computer
   * that exists for this test (`disposable`) may be used.
   */
  removeBackups() {
    if (!this.windows) return void this.ssh(`rm -rf -- '${this.path("home")}'; mkdir -p '${this.path("home", "Documents")}'`)
    assert(this.config.disposable === true, `${this.config.name} is not marked as disposable, so its backup folder is left alone.`)
    this.script(`Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath (Join-Path ([Environment]::GetFolderPath("MyDocuments")) "TenuVault Backups")`)
  }

  removeProfile(profile) {
    this.endApp(profile)
    this.ssh(this.windows ? `rmdir /s /q "${profile}"` : `rm -rf -- '${profile}'`)
    this.removeBackups()
  }

  close() {
    spawnSync("ssh", [...this.options, "-O", "exit", this.config.destination], { stdio: "ignore", timeout: 15_000 })
    rmSync(this.control, { recursive: true, force: true })
  }

  /** Installs the release and checks its signature. Returns the executable. */
  install(installer, version, publisher) {
    this.prepareFolder()
    if (!this.windows) {
      const app = this.path(version, "TenuVault.app")
      // Unpacked once per version. The signature is checked on every run.
      if (this.ssh(`[ -d '${app}' ] && echo there || true`) !== "there") {
        this.copy(installer, "TenuVault.zip")
        this.script(`cd '${this.config.folder}'
          rm -rf unpacking 0.*; mkdir unpacking; ditto -x -k TenuVault.zip unpacking; rm TenuVault.zip; mv unpacking '${version}'`, { timeout: 600_000 })
      }
      this.script(`codesign --verify --deep --strict '${app}'
        codesign -dv --verbose=2 '${app}' 2>&1 | grep 'TeamIdentifier=${publisher}' > /dev/null
        spctl --assess --type execute '${app}'`, { timeout: 600_000 })
      return `${app}/Contents/MacOS/TenuVault`
    }
    this.copy(installer, "TenuVault.exe")
    return this.script(`
      $setup = "${this.path("TenuVault.exe")}"
      $signature = Get-AuthenticodeSignature -LiteralPath $setup
      if ($signature.Status -ne "Valid" -or $signature.SignerCertificate.Subject -notlike "*${publisher}*") { throw "The installer is not signed as expected: $($signature.Status)" }
      Start-Process -FilePath $setup -ArgumentList "/S" -Wait
      Remove-Item -LiteralPath $setup
      $app = "$env:LOCALAPPDATA\\Programs\\TenuVault\\TenuVault.exe"
      $signature = Get-AuthenticodeSignature -LiteralPath $app
      if ($signature.Status -ne "Valid") { throw "The installed app is not signed: $($signature.Status)" }
      $app`, { timeout: 600_000 }).split("\n").at(-1).trim()
  }
}
