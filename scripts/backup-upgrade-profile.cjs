// Run as a dev Electron app to prepare or verify a throwaway upgrade profile.
const { app, safeStorage } = require("electron")
const { cpSync, readFileSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")

const { TV_SMOKE_UPGRADE_MODE: mode, TV_SMOKE_UPGRADE_PROFILE: profile, TV_SMOKE_UPGRADE_FIXTURE: fixture } = process.env
app.setName("TenuVault")
app.setPath("userData", profile)

app.whenReady().then(async () => {
  // Without a working credential store the first encryption below fails on Windows and macOS.
  const encrypted = process.platform !== "linux" || (safeStorage.getSelectedStorageBackend() !== "basic_text" && await safeStorage.isAsyncEncryptionAvailable())
  const frozen = JSON.parse(readFileSync(join(fixture, "app-state.bin"), "utf8"))
  const state = join(profile, "app-state.bin")
  if (mode === "seed") {
    const local = join(profile, "historical-backups")
    cpSync(join(fixture, "local"), local, { recursive: true })
    const contents = JSON.stringify({ ...frozen, "backup.localFolder": local })
    // Released versions up to 0.6 saved with the synchronous method. Electron 46 removes it.
    const encrypt = safeStorage.encryptString ? async text => safeStorage.encryptString(text) : text => safeStorage.encryptStringAsync(text)
    writeFileSync(state, encrypted ? await encrypt(contents) : contents, { mode: 0o600 })
  } else if (mode === "verify") {
    const contents = readFileSync(state)
    const readings = [encrypted ? (await safeStorage.decryptStringAsync(contents)).result : contents.toString("utf8")]
    // A released version that is installed again reads the same file with the synchronous method.
    if (encrypted && safeStorage.decryptString) readings.push(safeStorage.decryptString(contents))
    for (const text of readings) {
      const upgraded = JSON.parse(text)
      if (upgraded["backup.keyring"] !== frozen["backup.keyring"]) throw new Error("Upgrade changed the historical keyring")
      if (JSON.parse(upgraded["app.preferences"] ?? "{}").retentionDays !== 3210) throw new Error("The upgraded app did not save its state for earlier versions")
    }
  } else {
    throw new Error("Expected seed or verify")
  }
  app.quit()
}).catch(error => {
  console.error(error.message)
  app.exit(1)
})
