import { setTimeout as delay } from "node:timers/promises"
export { loadSettingsTransferFixture as loadFixture } from "../lib/fixtures/settings-transfer.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const panel = "#settings-transfer"
const exportTitle = "Export settings"
const reviewTitle = "Review settings from the file"
const appliedTitle = "Settings applied"
const exportDialog = '[role="dialog"]:has(h2:text-is("Export settings"))'
const reviewDialog = '[role="dialog"]:has(h2:text-is("Review settings from the file"))'
const appliedDialog = '[role="dialog"]:has(h2:text-is("Settings applied"))'

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 28) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-27",
  slug: "fv-27-settings-transfer",
  title: "Hand over settings to another admin",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "settings-transfer",
  expectedDialogs: [exportTitle, reviewTitle, appliedTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["export-file", "review-file", "apply-settings"],
  },
  sourceAnchors: [
    "src/renderer/components/SettingsTransfer.tsx",
    "src/shared/settings-transfer.ts",
    "src/renderer/pages/OnboardingPage.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Hand over settings to another admin",
    subtitleLines: ["Export your settings to a file, then review and apply them on another computer."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "One setup file, no secrets",
    subtitleLines: ["The file never holds sign-ins, license keys, the recovery key or client secrets."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-transfer", chapter: "Import and export",
      caption: "In Settings, open Import and export. The file holds settings, never sign-ins, keys or secrets.",
      action: "Show the Export settings and Import settings cards.",
      ready: ready(`${panel} button:has-text("Import settings")`), focus: focus("transfer-cards", panel),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "export-file", chapter: "Export settings",
      caption: "Export settings, keep This computer and the tenant ticked, and tick Include connection details for a new admin.",
      action: "Open the export dialog, include connection details and save the file.",
      ready: ready(exportDialog), focus: focus("export-dialog", exportDialog, 16),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "save-file", chapter: "Save the file",
      caption: "Save file writes a readable JSON file. Send it to the admin who sets up the other computer.",
      action: "Save the settings file and read the confirmation.",
      ready: { text: "Saved tenuvault-settings-2026-12-09.json", timeoutMs: 12_000, dismissHover: true },
      focus: focus("saved-file", "body", 0), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-file", chapter: "Review the file",
      caption: "On the other computer, Import settings lists each setting with its current value and the value in the file.",
      action: "Open the settings file and read the review of this computer and the connected tenant.",
      ready: ready(reviewDialog), focus: focus("review-dialog", reviewDialog, 16),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "check-warnings", chapter: "Settings that start unticked",
      caption: "Nightly builds and the backup schedule start unticked, with a warning. Tick only what this computer should run.",
      action: "Scroll to the schedule warning and the tenant that is not connected on this computer.",
      ready: ready(`${reviewDialog} section[aria-label="Fabrikam"]`), focus: focus("review-warnings", reviewDialog, 16),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "apply-settings", chapter: "Apply and check permissions",
      caption: "Apply the ticked settings. TenuVault lists what was applied and checks the permissions of services you turned on.",
      action: "Apply the selected settings and read the result and the permission check.",
      ready: ready(`${appliedDialog}:has-text("Permissions for the services you turned on")`), focus: focus("applied-dialog", appliedDialog, 16),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "review-file",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const transfer = page.locator(panel)
  const exporter = page.getByRole("dialog", { name: exportTitle, exact: true })
  const review = page.getByRole("dialog", { name: reviewTitle, exact: true })
  const applied = page.getByRole("dialog", { name: appliedTitle, exact: true })

  await step("open-transfer", undefined, async () => {
    await observe()
    await delay(7000)
  })

  await step("export-file", () => click(transfer.getByRole("button", { name: "Export settings", exact: true }), "Open Export settings"), async () => {
    await observe()
    await delay(3500)
    await click(exporter.getByText("Include connection details", { exact: true }), "Include connection details")
    await exporter.getByRole("checkbox", { checked: true }).nth(2).waitFor()
    await observe()
    await delay(4500)
  })

  await step("save-file", async () => {
    await click(exporter.getByRole("button", { name: "Save file", exact: true }), "Save the settings file")
    await exporter.waitFor({ state: "hidden" })
  }, async () => {
    await observe()
    await delay(3800)
  })

  await step("review-file", () => click(transfer.getByRole("button", { name: "Import settings", exact: true }), "Open the settings file"), async () => {
    await review.getByRole("button", { name: "Apply 4 settings", exact: true }).waitFor()
    await observe()
    await delay(8000)
  })

  await step("check-warnings", async () => {
    await review.locator('section[aria-label="Fabrikam"]').evaluate(element => element.scrollIntoView({ block: "end", behavior: "smooth" }))
  }, async () => {
    await observe()
    await delay(7000)
    await click(review.getByText(/^Show settings that are already the same/), "Show settings that are already the same")
    await review.getByText("Already the same", { exact: true }).waitFor()
    await observe()
    await delay(3500)
  })

  await step("apply-settings", () => click(review.getByRole("button", { name: "Apply 4 settings", exact: true }), "Apply the four ticked settings"), async () => {
    await observe()
    await delay(8500)
  })
  await click(applied.getByRole("button", { name: "Done", exact: true }), "Close the result")
  await applied.waitFor({ state: "hidden" })
}
