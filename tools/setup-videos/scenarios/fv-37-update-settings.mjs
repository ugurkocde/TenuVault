import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadUpdateSettingsFixture as loadFixture } from "../lib/fixtures/update-settings.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const automatic = "#settings-updates label:text-matches(\"^Download and install\")"
const nightly = "#settings-updates label:text-matches(\"^Get nightly builds\")"
const channelNote = "#settings-updates p:text-matches(\"^Enable this to try preview builds\")"
const check = "#settings-updates button:text-is(\"Check now\"):enabled"
const status = "#settings-updates p:text-is(\"TenuVault is up to date.\")"
const notes = "[role=\"dialog\"] section[aria-label=\"TenuVault 0.6.5\"]"
const updates = "#settings-updates div:has(> button:text-is(\"Check now\"))"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-37",
  slug: "fv-37-update-settings",
  title: "Check for updates and review channels",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "update-settings",
  expectedDialogs: ["What's new"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/WhatsNewDialog.tsx",
    "src/renderer/lib/whats-new.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated update status",
    transcriptLine: "The update check and release notes are simulated. No updater request was sent, no update was installed, and no preference was applied or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Check for updates and review channels",
    subtitleLines: ["Find the update controls, read the check result, and open the installed version’s notes."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Choose the update channel that fits your rollout",
    subtitleLines: ["Review What’s new before installing an update on an eligible build."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "find-update-settings", chapter: "Update preferences",
      caption: "Settings → Updates shows whether TenuVault downloads and installs updates automatically. Your organization may manage this option.",
      action: "Show the automatic-update setting.",
      ready: ready(automatic),
      focus: { id: "find-update-settings-focus", selector: automatic, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-channels", chapter: "Stable and nightly",
      caption: "Get nightly builds opts into preview builds between stable releases. Turn it off to return to the stable channel.",
      action: "Show the channel option and its current state.",
      ready: ready(nightly),
      focus: { id: "review-channels-focus", selector: nightly, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-channel-note", chapter: "Pending updates",
      caption: "Switching channels replaces a pending update. Nightly builds may contain bugs, so check the channel before changing it.",
      action: "Highlight the explanatory text below the channel control.",
      ready: ready(channelNote),
      focus: { id: "read-channel-note-focus", selector: channelNote, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "check-for-updates", chapter: "Check now",
      caption: "Select Check now to query the chosen channel. In this simulated check, the installed version is up to date.",
      action: "Run the fixture-only update check and show its status.",
      ready: ready(status),
      focus: { id: "check-for-updates-focus", selector: status, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-whats-new", chapter: "Release notes",
      caption: "What’s new shows the changes in the installed version. Open it from Updates or from Help in the sidebar.",
      action: "Open What’s new and wait for the fixture release entry.",
      ready: ready(notes),
      focus: { id: "read-whats-new-focus", selector: notes, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "return-to-updates", chapter: "Return to the update controls",
      caption: "After reading the notes, return to Updates. When a build is ready, this is where the restart and update control appears.",
      action: "Close the release notes and show the update controls again.",
      ready: ready(check),
      focus: { id: "return-to-updates-focus", selector: updates, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "check-for-updates",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("find-update-settings", undefined, () => holdView(page, automatic))
  await step("review-channels", undefined, () => holdView(page, nightly))
  await step("read-channel-note", undefined, () => holdView(page, channelNote))
  await step("check-for-updates", async () => {
    await click(page.getByRole("button", { name: "Check now", exact: true }), "Open Check now")
  }, () => holdView(page, status))
  await step("read-whats-new", async () => {
    await click(page.getByRole("button", { name: "What's new", exact: true }), "Open What's new")
  }, () => holdView(page, notes))
  await step("return-to-updates", async () => {
    await click(page.getByRole("button", { name: "Done", exact: true }), "Open Done")
  }, () => holdView(page, updates))
}
