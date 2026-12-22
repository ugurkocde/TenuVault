import { setTimeout as delay } from "node:timers/promises"
export { loadUpdateChannelsFixture as loadFixture } from "../lib/fixtures/update-channels.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const nightly = "0.7.1-nightly.20261212040000"
const card = '#settings-updates > div'
const whatsNewTitle = "What's new"
const whatsNewDialog = '[role="dialog"]:has(h2:text-is("What\'s new"))'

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
  id: "FV-37",
  slug: "fv-37-update-channels",
  title: "Check for updates and change channels",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "update-channels",
  expectedDialogs: [whatsNewTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["switch-to-nightly", "check-nightly", "read-pending-notes"],
  },
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/WhatsNewDialog.tsx",
    "src/main/updates.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Check for updates and change channels",
    subtitleLines: ["Check for updates, choose stable or nightly builds, and read what changed."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Stay on the channel you trust",
    subtitleLines: ["Untick Get nightly builds at any time to return to the current stable release."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-updates", chapter: "Update status",
      caption: "In Settings, open Updates. Automatic updates are on, and the status line shows the current state.",
      action: "Show the Updates section with automatic updates on and the stable channel.",
      ready: ready(`${card}:has-text("TenuVault is up to date.")`), focus: focus("updates-card", card),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "check-stable", chapter: "Check now",
      caption: "Select Check now to check the stable channel right away. This version is up to date.",
      action: "Check for a stable update and read the status line.",
      ready: ready(`${card} button:not([disabled]):has-text("Check now")`), focus: focus("check-now", card),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "switch-to-nightly", chapter: "Get nightly builds",
      caption: "Tick Get nightly builds to also receive preview builds between stable releases.",
      action: "Opt into the nightly channel.",
      ready: ready(`${card} label:has-text("Get nightly builds") input:checked`), focus: focus("nightly-channel", card),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "check-nightly", chapter: "A nightly build is ready",
      caption: "Check now again. The nightly build downloads in the background and waits for Restart and update.",
      action: "Check the nightly channel and show the pending nightly build without installing it.",
      ready: ready(`${card} p:text-is("Version ${nightly} is ready to install.")`), focus: focus("nightly-ready", card),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "read-pending-notes", chapter: "Notes of the pending build",
      caption: "Show what is new lists the changes in the build that is waiting to install.",
      action: "Expand the notes of the pending nightly build.",
      ready: ready(`${card} section[aria-label="TenuVault ${nightly}"]`), focus: focus("pending-notes", card),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "open-whats-new", chapter: "What’s new",
      caption: "What’s new lists recent releases up to the version you run, with links to their changes.",
      action: "Open the What's new dialog and read the notes of the installed version.",
      ready: { role: { role: "heading", name: whatsNewTitle }, timeoutMs: 12_000, dismissHover: true },
      focus: focus("whats-new-dialog", whatsNewDialog, 16), holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "check-nightly",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const updates = page.locator(card)
  const checkNow = updates.getByRole("button", { name: "Check now", exact: true })
  const status = (/** @type {string} */ text) => updates.getByText(text, { exact: true })
  const dialog = page.getByRole("dialog", { name: whatsNewTitle, exact: true })

  await step("open-updates", undefined, async () => {
    await observe()
    await delay(7000)
  })

  await step("check-stable", undefined, async () => {
    await click(checkNow, "Check the stable channel now")
    await status("TenuVault is up to date.").waitFor()
    await observe()
    await delay(6500)
  })

  await step("switch-to-nightly", () => click(updates.getByRole("checkbox", { name: "Get nightly builds" }), "Opt into nightly builds"), async () => {
    await observe()
    await delay(7500)
  })

  await step("check-nightly", () => click(checkNow, "Check the nightly channel"), async () => {
    await updates.getByRole("button", { name: "Restart and update", exact: true }).waitFor()
    await observe()
    await delay(7500)
  })

  await step("read-pending-notes", () => click(updates.getByRole("button", { name: `Show what is new in ${nightly}`, exact: true }), "Show the notes of the pending build"), async () => {
    await observe()
    await delay(8000)
  })

  await step("open-whats-new", () => click(updates.getByRole("button", { name: "What's new", exact: true }), "Open What's new"), async () => {
    await dialog.getByText("Version 0.7.0", { exact: false }).first().waitFor()
    await observe()
    await delay(8000)
  })
  await click(dialog.getByRole("button", { name: "Done", exact: true }), "Close What's new")
  await dialog.waitFor({ state: "hidden" })
}
