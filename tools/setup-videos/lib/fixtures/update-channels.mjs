import { customizeSettingsPanels, extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/**
 * Updates on the stable channel, with a nightly build waiting once the admin
 * opts into nightly builds. Restart and update is never called.
 * @param {FixtureHandlers} handlers
 */
function customizeUpdates({ ipcHandlers }) {
  const currentVersion = "0.7.0"
  const nightlyVersion = "0.7.1-nightly.20261212040000"
  const releases = "https://github.com/ugurkocde/TenuVault/releases/tag/v"
  const issue = (/** @type {string} */ text, /** @type {number} */ number, /** @type {string} */ group) => ({
    text, group, reference: "#" + number, url: "https://github.com/ugurkocde/TenuVault/pull/" + number,
  })
  /** @param {string} version @param {"stable" | "nightly"} channel @param {string} publishedAt @param {ReturnType<typeof issue>[]} changes @param {boolean} installed */
  const entry = (version, channel, publishedAt, changes, installed) => ({
    version, channel, title: "TenuVault " + version, publishedAt, url: releases + version, changes, issues: [], unseen: false, installed,
  })
  const whatsNew = {
    currentVersion, lastSeenVersion: currentVersion, hasUnseen: false, announceStable: false, error: null,
    entries: [
      entry(nightlyVersion, "nightly", "2026-12-12T04:00:00.000Z", [
        issue("Backup history shows which types a run could not read.", 612, "Backups"),
        issue("Restore preview lists the groups it will remap before any write.", 608, "Restore"),
        issue("Settings import names each field a PDF branding change touches.", 604, "Settings"),
      ], false),
      entry(currentVersion, "stable", "2026-12-04T09:00:00.000Z", [
        issue("Assigned groups are saved with each backup and can be recreated on restore.", 590, "Backups"),
        issue("Audit log export includes the job details of each event.", 585, "Audit log"),
        issue("Settings import and export carries the PDF branding with its logo.", 581, "Settings"),
      ], true),
      entry("0.6.5", "stable", "2026-11-20T09:00:00.000Z", [
        issue("Scheduled backups skip a run while another backup of the tenant is running.", 562, "Backups"),
        issue("The tenant dashboard shows the latest framework score.", 557, "Dashboard"),
      ], true),
    ],
  }
  let prefs = {
    closedAppBackups: false, startAtLogin: false, keepRunningInTray: false, retentionDays: 30,
    firstBackupNoteSeen: true, autoUpdate: true, nightlyUpdates: false, autoUpdateManaged: false,
  }
  ipcHandlers["preferences:get"] = () => prefs
  ipcHandlers["preferences:set"] = changes => {
    if (!changes || typeof changes !== "object" || Object.keys(changes).join() !== "nightlyUpdates"
      || typeof (/** @type {{ nightlyUpdates?: unknown }} */ (changes)).nightlyUpdates !== "boolean") {
      throw new Error("Only the update channel can change here.")
    }
    prefs = { ...prefs, ...changes }
    return prefs
  }
  ipcHandlers["updates:status"] = () => ({ state: "not-available" })
  ipcHandlers["updates:check"] = () => new Promise(resolve => setTimeout(() => resolve(prefs.nightlyUpdates
    ? { state: "ready", version: nightlyVersion }
    : { state: "not-available" }), 900))
  ipcHandlers["updates:whatsNew"] = () => whatsNew
  ipcHandlers["updates:markWhatsNewSeen"] = () => whatsNew
}

export function loadUpdateChannelsFixture() {
  return extendReadOnlyFixture("/portal/settings?section=updates", customizeSettingsPanels, customizeUpdates)
}
