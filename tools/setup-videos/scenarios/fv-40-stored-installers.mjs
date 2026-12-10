import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadStoredInstallersFixture as loadFixture } from "../lib/fixtures/stored-installers.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const installerSection = 'section[aria-labelledby="stored-sources-heading"]'
const capturedName = "Demo Support Toolkit"
const legacyName = "Demo Inventory Utility"
const capturedRow = `${installerSection} li:has(> div > h3:text-is("${capturedName}"))`
const legacyRow = `${installerSection} li:has(> div > h3:text-is("${legacyName}"))`

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-40",
  slug: "fv-40-stored-installers",
  title: "Browse and export stored app installers",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "stored-installers",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["inspect-captured-installer", "inspect-legacy-installer", "find-installer-export"],
  },
  sourceAnchors: [
    "src/renderer/pages/AppBackupPage.tsx",
    "src/shared/app-sources/types.ts",
    "src/main/app-sources/service.ts",
    "src/main/index.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated installers",
    transcriptLine: "Silent walkthrough with synthetic installer records, file details, and an unreadable-source warning. The export control is shown for reference. No file was exported.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Browse and export stored app installers",
    subtitleLines: ["Find a stored package, inspect its details, and locate its export control."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Export the package you reviewed",
    subtitleLines: ["Confirm the filename and choose a destination with hard-link support."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the tenant identity in the fixed desktop switcher.",
  }],
  steps: [
    {
      id: "open-installer-backups", chapter: "Installer backups",
      caption: "In App Backup, open Backups to see the stored packages in this tenant’s connected installer folder.",
      action: "Show the installer catalog with a captured package and a legacy archive.",
      ready: ready("heading", "Installer backups"),
      focus: { id: "installer-folder-heading", selector: `${installerSection} div:has(> #stored-sources-heading)`, padding: 34 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "search-installer-backups", chapter: "Search the connected folder",
      caption: "Search backups and archives by app label or filename to narrow the list.",
      action: "Filter to the captured package by its demo filename.",
      ready: ready("textbox", "Search backups and archives"),
      focus: { id: "installer-search", selector: `${installerSection} label[for="source-search"]`, padding: 48 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-captured-installer", chapter: "Captured installer details",
      caption: "Captured from Intune identifies an Intune backup. Open File details to check its SHA-256 and content version before you use it.",
      action: "Expand File details for the captured installer.",
      ready: { selector: `${capturedRow} details[open]`, timeoutMs: 12_000, dismissHover: true },
      focus: { id: "captured-installer-row", selector: capturedRow, padding: 20 },
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-legacy-installer", chapter: "Legacy archive details",
      caption: "A legacy local archive is a previously selected file. Export archive retrieves that file. Restore to tenant is available for captured backups.",
      action: "Expand File details for the legacy local archive and verify that it offers export only.",
      ready: { selector: `${legacyRow} details[open]`, timeoutMs: 12_000, dismissHover: true },
      focus: { id: "legacy-installer-row", selector: legacyRow, padding: 20 },
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "review-unreadable-source", chapter: "Check unreadable sources",
      caption: "If a stored source is unreadable, check its folder and the matching recovery key. The warning can appear alongside other readable packages.",
      action: "Show the simulated unreadable-source warning above the list.",
      ready: { text: "A stored source could not be read. Check the source folder and recovery key.", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "installer-recovery-warning", selector: `${installerSection} p[role="status"]:has-text("Check the source folder and recovery key")`, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-installer-export", chapter: "Find the installer export control",
      caption: "Export installer retrieves the original installer payload. Choose a new filename on a destination with hard-link support. Existing files are preserved.",
      action: "Point to the captured installer’s export control while leaving the file picker closed.",
      ready: ready("button", "Export installer"),
      focus: { id: "installer-export-control", selector: `${capturedRow} button:text-is("Export installer")`, padding: 52 },
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-installer-backups",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const section = page.getByRole("region", { name: "Installer backups", exact: true })
  const captured = section.getByRole("listitem").filter({ has: page.getByRole("heading", { name: capturedName, exact: true }) })
  const legacy = section.getByRole("listitem").filter({ has: page.getByRole("heading", { name: legacyName, exact: true }) })
  const search = section.getByRole("textbox", { name: "Search backups and archives", exact: true })
  const exportControl = captured.getByRole("button", { name: "Export installer", exact: true })
  const unreadable = section.getByRole("status").filter({ hasText: "Check the source folder and recovery key." })

  await step("open-installer-backups", undefined, async () => {
    await page.getByRole("navigation", { name: "App Backup sections", exact: true })
      .getByRole("link", { name: "Backups", exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
    await captured.getByText(/^Captured from Intune ·/).waitFor()
    await legacy.getByText(/^Legacy local archive ·/).waitFor()
    await delay(7400)
  })
  await step("search-installer-backups", () => smoothScrollTo(page, search), async () => {
    await click(search, "Focus the installer search")
    await search.fill("Demo-Support-Toolkit.zip")
    await legacy.waitFor({ state: "hidden" })
    await captured.waitFor()
    await observe()
    await delay(7300)
  })
  await step("inspect-captured-installer", async () => {
    await click(captured.locator("summary").filter({ hasText: "File details" }), "Open the captured installer’s file details")
  }, async () => {
    const version = captured.getByText(/^Content version 3\./)
    await version.waitFor()
    await smoothScrollTo(page, version)
    await delay(7700)
  })
  await step("inspect-legacy-installer", async () => {
    await search.fill("Demo-Inventory-Utility.intunewin")
    await captured.waitFor({ state: "hidden" })
    await click(legacy.locator("summary").filter({ hasText: "File details" }), "Open the legacy archive’s file details")
  }, async () => {
    const legacyDetail = legacy.getByText(/^Previously selected local file\./)
    await legacy.getByRole("button", { name: "Export archive", exact: true }).waitFor()
    if (await legacy.getByRole("button", { name: "Restore to tenant…", exact: true }).count()) {
      throw new Error("A legacy archive should not offer restore.")
    }
    await smoothScrollTo(page, legacyDetail)
    await delay(7700)
  })
  await step("review-unreadable-source", async () => {
    await search.clear()
    await smoothScrollTo(page, unreadable)
  }, async () => {
    await smoothScrollTo(page, unreadable)
    await delay(7200)
  })
  await step("find-installer-export", () => smoothScrollTo(page, exportControl), async () => {
    await smoothScrollTo(page, exportControl)
    await delay(8000)
  })
}
