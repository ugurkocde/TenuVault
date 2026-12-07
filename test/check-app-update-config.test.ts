import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const script = resolve(import.meta.dirname, "../scripts/check-app-update-config.cjs")
const macResources = "mac-arm64/TenuVault.app/Contents/Resources"
const winResources = "win-unpacked/resources"
const stableConfig = `provider: github
owner: ugurkocde
repo: TenuVault
channel: latest
releaseType: release
updaterCacheDirName: tenuvault-desktop-updater
`

let distDir: string

beforeEach(() => {
  distDir = mkdtempSync(join(tmpdir(), "tv-app-update-"))
})

afterEach(() => {
  rmSync(distDir, { recursive: true, force: true })
})

function addConfig(resources: string, config = stableConfig) {
  const dir = join(distDir, resources)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "app-update.yml")
  writeFileSync(path, config)
  return path
}

function check(channel = "") {
  return spawnSync(process.execPath, [script, distDir], {
    encoding: "utf8",
    env: { ...process.env, TENUVAULT_RELEASE_CHANNEL: channel },
  })
}

describe("packaged updater configuration check", () => {
  it("checks every macOS and Windows package", () => {
    const paths = [
      addConfig(macResources),
      addConfig("mac/TenuVault.app/Contents/Resources"),
      addConfig(winResources),
      addConfig("win-arm64-unpacked/resources"),
    ]
    const result = check()
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split(/\r?\n/).sort()).toEqual(paths.map(path => `OK: ${path}`).sort())
  })

  it("fails when a package is missing app-update.yml", () => {
    addConfig(macResources)
    mkdirSync(join(distDir, winResources), { recursive: true })
    const result = check()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("::error::")
    expect(result.stderr).toContain(join(distDir, winResources, "app-update.yml"))
  })

  it("fails when the channel is wrong", () => {
    const path = addConfig(macResources, stableConfig.replace("channel: latest", "channel: nightly"))
    const result = check()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`::error::${path}: expected channel to be latest`)
  })

  it("fails when no packaged apps are present", () => {
    writeFileSync(join(distDir, "TenuVault.dmg"), "")
    const result = check()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`::error::${distDir}: no packaged app found`)
  })

  it("requires the nightly channel and prerelease type for nightly builds", () => {
    const wrongChannel = addConfig(macResources)
    const stableResult = check("nightly")
    expect(stableResult.status).toBe(1)
    expect(stableResult.stderr).toContain(`::error::${wrongChannel}: expected channel to be nightly`)

    const nightlyChannel = stableConfig.replace("channel: latest", "channel: nightly")
    const wrongReleaseType = addConfig(macResources, nightlyChannel)
    const channelOnlyResult = check("nightly")
    expect(channelOnlyResult.status).toBe(1)
    expect(channelOnlyResult.stderr).toContain(`::error::${wrongReleaseType}: expected releaseType to be prerelease`)

    const path = addConfig(macResources, nightlyChannel.replace("releaseType: release", "releaseType: prerelease"))
    const nightlyResult = check("nightly")
    expect(nightlyResult.status).toBe(0)
    expect(nightlyResult.stdout).toContain(`OK: ${path}`)
  })

  it("fails when the updater cache directory name is empty", () => {
    const path = addConfig(winResources, stableConfig.replace("tenuvault-desktop-updater", "''"))
    const result = check()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`::error::${path}: expected a non-empty updaterCacheDirName`)
  })
})
