const { join } = require("node:path")

// extraResources copies the standalone helpers outside app.asar. Sign those exact
// packaged copies for each Windows architecture before the installers are assembled.
module.exports = async function signCaptureHelper(context) {
  if (context.electronPlatformName !== "win32" || !context.packager.platformSpecificBuildOptions.azureSignOptions) return
  const packagedHelpers = [
    ["managed backup service", join(context.appOutDir, "resources", "managed", "TenuVault.Service.exe")],
    ["managed backup installer", join(context.appOutDir, "resources", "managed", "Install-TenuVaultService.ps1")],
    ["capture helper", join(context.appOutDir, "resources", "app-backup", "TenuVault.Capture.exe")],
    ["certificate helper", join(context.appOutDir, "resources", "certificates", "TenuVault.Certificates.exe")],
    ["MCP stdio bridge", join(context.appOutDir, "resources", "mcp", "tenuvault-mcp.exe")],
    ["MCP device verifier", join(context.appOutDir, "resources", "mcp", "tenuvault-verify.exe")],
  ]
  for (const [helperLabel, helperPath] of packagedHelpers) {
    if (!await context.packager.signIf(helperPath)) throw new Error(`The packaged Windows ${helperLabel} was not signed.`)
  }
}
