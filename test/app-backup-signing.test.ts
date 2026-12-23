import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"

const signCaptureHelper = createRequire(import.meta.url)("../scripts/sign-capture-helper.cjs")
it("packages the signed macOS helper at the path registered with launchd", () => {
  const { mac } = createRequire(import.meta.url)("../electron-builder.config.cjs")
  const plist = "com.tenuvault.desktop.capture.plist"
  const binary = "Contents/MacOS/tenuvault-capture"
  expect(mac.binaries).toContain(binary)
  const skipFirstPass = (path: string) => mac.signIgnore.some((pattern: string) => new RegExp(pattern).test(path))
  const bundle = "/dist/mac-arm64/TenuVault.app"
  expect(skipFirstPass(`${bundle}/Contents/MacOS/TenuVault`)).toBe(true)
  expect(skipFirstPass(bundle)).toBe(false)
  for (const helper of mac.binaries) expect(skipFirstPass(`${bundle}/${helper}`)).toBe(false)
  expect(mac.extraFiles).toEqual(expect.arrayContaining([
    { from: "out/helper/tenuvault-capture", to: "MacOS/tenuvault-capture" },
    { from: `native/app-backup/mac/${plist}`, to: `Library/LaunchDaemons/${plist}` },
  ]))
  const source = readFileSync(join(import.meta.dirname, "../native/app-backup/mac", plist), "utf8")
  expect(source).toContain(`<key>BundleProgram</key><string>${binary}</string>`)
  const verify = readFileSync(join(import.meta.dirname, "../scripts/nightly-verification/install-macos.sh"), "utf8")
  expect(verify).toContain(binary)
  expect(verify).toContain(plist)
})

function context(platform = "win32", signed = true) {
  return { electronPlatformName: platform, appOutDir: "/build/win-unpacked", packager: {
    platformSpecificBuildOptions: { azureSignOptions: signed ? { endpoint: "configured" } : undefined },
    signIf: vi.fn(async () => true),
  } }
}
it("signs the actual packaged helpers for every architecture before installer creation", async () => {
  for (const folder of ["win-unpacked", "win-arm64-unpacked"]) {
    const value = context()
    value.appOutDir = join("build", folder)
    await signCaptureHelper(value)
    expect(value.packager.signIf).toHaveBeenCalledTimes(6)
    expect(value.packager.signIf).toHaveBeenCalledWith(join(value.appOutDir, "resources", "managed", "TenuVault.Service.exe"))
    expect(value.packager.signIf).toHaveBeenCalledWith(join(value.appOutDir, "resources", "managed", "Install-TenuVaultService.ps1"))
    expect(value.packager.signIf).toHaveBeenCalledWith(join(value.appOutDir, "resources", "app-backup", "TenuVault.Capture.exe"))
    expect(value.packager.signIf).toHaveBeenCalledWith(join(value.appOutDir, "resources", "certificates", "TenuVault.Certificates.exe"))
    expect(value.packager.signIf).toHaveBeenCalledWith(join(value.appOutDir, "resources", "mcp", "tenuvault-mcp.exe"))
    expect(value.packager.signIf).toHaveBeenCalledWith(join(value.appOutDir, "resources", "mcp", "tenuvault-verify.exe"))
  }
})
it("leaves unsigned PR packages and non-Windows builds unsigned", async () => {
  for (const value of [context("win32", false), context("darwin"), context("linux")]) {
    await signCaptureHelper(value)
    expect(value.packager.signIf).not.toHaveBeenCalled()
  }
})
it("stops packaging if the configured signer skips or fails the helper", async () => {
  const value = context()
  value.packager.signIf.mockResolvedValueOnce(false)
  await expect(signCaptureHelper(value)).rejects.toThrow("not signed")
  value.packager.signIf.mockRejectedValueOnce(new Error("signing failed"))
  await expect(signCaptureHelper(value)).rejects.toThrow("signing failed")
})
