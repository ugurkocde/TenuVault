import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadRestoreWriteHistoryFixture as loadFixture } from "../lib/fixtures/restore-write-history.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {boolean} [landscape] @returns {FocusAnchor} */
function focus(id, selector, landscape = false) {
  return { id, selector, crop16x9: landscape, crop9x16: true, highlight: false, padding: 28 }
}

const confirmTitle = "Allow another attempt?"
const history = '#settings-storage div:has(> div > h3:text-is("Restore write history"))'
/** @param {string} label */
const record = label => `${history} div.border-t:has(> p.font-medium:text-is("${label}"))`
const uncertain = record("WIN - Compliance Baseline")
const reconciled = record("WIN - Defender Baseline")
const appliedForm = uncertain + ' form[aria-label="Confirm applied"]'
const confirmDialog = '[role="alertdialog"]:has(:text-is("Allow another attempt?")), [role="dialog"]:has(:text-is("Allow another attempt?"))'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-47",
  slug: "fv-47-restore-write-history",
  title: "Review interrupted restore writes",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "restore-write-history",
  expectedDialogs: [confirmTitle],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/shared/services/presentation.ts",
    "docs-site/src/content/docs/restore/limitations.md",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review interrupted restore writes",
    subtitleLines: ["Read the write history and find the right way to resolve an uncertain write."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check the admin center first",
    subtitleLines: ["Resolve an uncertain write only after checking the object in the named admin center."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-history", chapter: "Restore write history",
      caption: "In Settings, Storage and recovery holds the restore write history for the tenant you choose, newest first.",
      action: "Find the restore history tenant and the write history card.",
      ready: ready(uncertain), focus: focus("write-history", history),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-uncertain", chapter: "An uncertain write",
      caption: "Uncertain means the response was lost. TenuVault blocks the same write until you resolve it.",
      action: "Read the uncertain record: name, time, state, method and path.",
      ready: ready(uncertain), focus: focus("uncertain-record", uncertain, true),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "confirm-applied", chapter: "If the object exists",
      caption: "If the object exists in the Intune admin center, Confirm applied asks for its object ID. Cancel closes the form without saving.",
      action: "Open the Confirm applied form, read it and cancel.",
      ready: ready(appliedForm), focus: focus("applied-form", uncertain, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "confirm-not-applied", chapter: "If it does not exist",
      caption: "If it does not exist, Confirm not applied allows another attempt. Only choose it after checking the tenant.",
      action: "Open the Confirm not applied question and cancel it.",
      ready: ready(confirmDialog), focus: focus("not-applied-confirmation", confirmDialog, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "reconciled", chapter: "Reconciled writes",
      caption: "A reconciled write keeps its object ID. Correct applied ID fixes a wrong ID, and Allow a new operation clears the record.",
      action: "Read the reconciled record and its two actions without using them.",
      ready: { ...ready(reconciled + ' button:text-is("Correct applied ID")'), forbidSelectors: [confirmDialog] },
      focus: focus("reconciled-record", reconciled, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "refresh", chapter: "Refresh the history",
      caption: "Refresh history reads the journal again, for example after a retry from the restore wizard.",
      action: "Refresh the history.",
      ready: ready(history + ' button:text-is("Refresh history")'), focus: focus("refresh-history", history),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-uncertain",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const card = page.locator(history)
  const pending = page.locator(uncertain)
  const fixed = page.locator(reconciled)

  await step("open-history", undefined, async () => {
    await smoothScrollTo(page, page.getByText("Restore history tenant"))
    await delay(4000)
    await smoothScrollTo(page, card.getByText("Restore write history", { exact: true }))
    await delay(5000)
  })

  await step("read-uncertain", () => smoothScrollTo(page, pending), async () => {
    await smoothScrollTo(page, pending.getByText(/· uncertain ·/))
    await delay(5000)
    await smoothScrollTo(page, pending.getByText(/^POST deviceManagement\/deviceCompliancePolicies/))
    await delay(4500)
  })

  await step("confirm-applied", () => click(pending.getByRole("button", { name: "Confirm applied", exact: true }), "Open Confirm applied"), async () => {
    await smoothScrollTo(page, page.locator(appliedForm).getByText(/^After checking the Microsoft Intune admin center/))
    await delay(6500)
    await click(page.locator(appliedForm).getByRole("button", { name: "Cancel", exact: true }), "Cancel without saving")
    await page.locator(appliedForm).waitFor({ state: "detached" })
    await delay(1500)
  })

  await step("confirm-not-applied", () => click(pending.getByRole("button", { name: "Confirm not applied", exact: true }), "Open Confirm not applied"), async () => {
    await delay(6500)
  })

  await step("reconciled", async () => {
    await click(page.locator(confirmDialog).getByRole("button", { name: "Cancel", exact: true }), "Cancel the question")
    await page.locator(confirmDialog).waitFor({ state: "detached" })
    await smoothScrollTo(page, fixed)
  }, async () => {
    await smoothScrollTo(page, fixed.getByText(/· reconciled ·/))
    await delay(4000)
    await smoothScrollTo(page, fixed.getByRole("button", { name: "Correct applied ID", exact: true }))
    await delay(3000)
    await smoothScrollTo(page, fixed.getByRole("button", { name: "Allow a new operation", exact: true }))
    await delay(3500)
  })

  await step("refresh", () => smoothScrollTo(page, card.getByRole("button", { name: "Refresh history", exact: true })), async () => {
    await click(card.getByRole("button", { name: "Refresh history", exact: true }), "Refresh history")
    await pending.waitFor()
    await delay(6000)
  })
}
