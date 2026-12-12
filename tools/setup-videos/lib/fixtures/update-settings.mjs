import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers }) {
  const preferences = /** @type {Record<string, unknown>} */ (ipcHandlers["preferences:get"]())
  const currentVersion = "0.6.5"
  const upToDate = { state: "not-available" }
  const whatsNew = {
    currentVersion, lastSeenVersion: currentVersion, hasUnseen: false, announceStable: false, error: null,
    entries: [{
      version: currentVersion, channel: "stable", installed: true, unseen: false,
      publishedAt: "2026-12-08T10:00:00.000Z",
      changes: [{ group: "Demo notes", text: "Review saved governance evidence from the desktop." }], issues: [],
    }],
  }
  ipcHandlers["preferences:get"] = () => ({ ...preferences, autoUpdate: true, nightlyUpdates: false })
  ipcHandlers["updates:status"] = () => ({ state: "idle" })
  // Both return fixture data only. No release discovery or preference persistence runs.
  ipcHandlers["updates:check"] = () => upToDate
  ipcHandlers["updates:whatsNew"] = () => whatsNew
  ipcHandlers["updates:markWhatsNewSeen"] = () => whatsNew
}

export function loadUpdateSettingsFixture() {
  return loadBatch4Fixture("/portal/settings?section=updates", customize, { settings: true })
}
