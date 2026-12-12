import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/restore-write-history.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-47",
  slug: "fv-47-restore-write-history",
  title: "Review an interrupted restore write",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "restore-write-history",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "docs-site/src/content/docs/restore/limitations.md",
    "src/main/storage/restore-journal.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated recorded restore journal",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for recorded restore journal.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review an interrupted restore write",
    subtitleLines: ["Find a recorded write and inspect the available recovery choices."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Verify the target service before acting on an uncertain entry."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }, {
    id: "restore-history-tenant-picker", selector: '#settings-storage label:has-text("Restore history tenant") select',
    required: false, padding: 3, reason: "Cover the selected tenant if the restore history picker is in view.",
  }],
  steps: [
    {
      id: "find-journal", chapter: "Find restore write history",
      caption: "Open Storage and recovery in Settings and find Restore write history.",
      action: "Find restore write history.",
      ready: { selector: "#settings-storage :text-is(\"Restore write history\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "find-journal", selector: "#settings-storage :text-is(\"Restore write history\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "identify-outcome", chapter: "Read the recorded outcome",
      caption: "The encryption write is uncertain. Check the target service in the admin center before deciding what happened.",
      action: "Read the recorded outcome.",
      ready: { selector: "#settings-storage p:has-text(\"· uncertain ·\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "identify-outcome", selector: "#settings-storage p:has-text(\"· uncertain ·\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-records", chapter: "Compare a completed entry",
      caption: "A completed entry records the write and the resulting object. A separate uncertain entry stays blocked.",
      action: "Compare a completed entry.",
      ready: { selector: "#settings-storage p:has-text(\"· complete ·\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "compare-records", selector: "#settings-storage p:has-text(\"· complete ·\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-actions", chapter: "Choose how to proceed",
      caption: "Confirm applied records the verified object. Confirm not applied allows another attempt once you’ve verified the object is absent.",
      action: "Choose how to proceed.",
      ready: { selector: "#settings-storage div:has(> button:text-is(\"Confirm applied\")):has(> button:text-is(\"Confirm not applied\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-actions", selector: "#settings-storage div:has(> button:text-is(\"Confirm applied\")):has(> button:text-is(\"Confirm not applied\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "stop-at-choice", chapter: "Inspect the reconciliation form",
      caption: "This demo opens Confirm applied and stops at the form. It submits no reconciliation and starts no retry.",
      action: "Inspect the reconciliation form.",
      ready: { selector: "form[aria-label=\"Confirm applied\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "stop-at-choice", selector: "form[aria-label=\"Confirm applied\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "find-journal",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("find-journal", undefined, async () => {
    await page.locator("#settings-storage :text-is(\"Restore write history\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("identify-outcome", undefined, async () => {
    await page.locator("#settings-storage p:has-text(\"· uncertain ·\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("compare-records", undefined, async () => {
    await page.locator("#settings-storage p:has-text(\"· complete ·\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-actions", undefined, async () => {
    await page.locator("#settings-storage div:has(> button:text-is(\"Confirm applied\")):has(> button:text-is(\"Confirm not applied\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("stop-at-choice", async () => {
    await click(button("Confirm applied"), "Inspect the reconciliation form")
  }, async () => {
    await page.locator("form[aria-label=\"Confirm applied\"]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
