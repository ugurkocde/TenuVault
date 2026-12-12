import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadAcceptedDeviationsFixture as loadFixture } from "../lib/fixtures/accepted-deviations.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const form = "section[aria-label=\"Organization customizations\"] > form"
const active = "section[aria-label=\"Organization customizations\"] li:has(:text-is(\"Kiosk lock timeout\"))"
const register = "section[aria-label=\"Accepted deviations\"] ul:has(a:text-is(\"Pilot sync interval\"))"
const expired = "section[aria-label=\"Accepted deviations\"] li:has(a:text-is(\"Pilot sync interval\"))"
const registerHeading = "section[aria-label=\"Accepted deviations\"] h3"
const audit = "section[aria-label=\"Accepted deviations\"] p:has(a:text-is(\"Audit Log\"))"
const expiredCount = "section[aria-label=\"Accepted deviations\"] p:text-is(\"1 of 3 deviations shown.\")"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-31",
  slug: "fv-31-accepted-deviations",
  title: "Review customizations and accepted deviations",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "accepted-deviations",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/standards/CustomizationsTab.tsx",
    "src/renderer/features/standards/CustomizationsPanel.tsx",
    "src/renderer/features/governance/DeviationsTab.tsx",
    "src/renderer/features/governance/model.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated deviations",
    transcriptLine: "The customization records, review reasons, owners, and expiry dates are simulated. No decision was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review customizations and accepted deviations",
    subtitleLines: ["Find the owning record, check its re-review date, and trace the decision."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Re-review expired deviations",
    subtitleLines: ["Open the owning screen and record a new decision when the exception is still needed."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "find-customization-form", chapter: "Document an intentional difference",
      caption: "Use Customizations to name the policy setting, document its local value and reason, and give someone ownership and a date for review.",
      action: "Show the documentation form with its required fields.",
      ready: ready(active),
      focus: { id: "find-customization-form-focus", selector: form, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-active-record", chapter: "Active customization",
      caption: "The kiosk timeout record has an owner, a reason, a version, and a future re-review date.",
      action: "Show the active kiosk record in the customization list.",
      ready: ready(active),
      focus: { id: "read-active-record-focus", selector: active, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-register", chapter: "Unified register",
      caption: "Accepted Deviations combines customizations, reviewed hygiene findings, and standard exceptions. Each row points back to its source.",
      action: "Open Accepted deviations and show the saved rows.",
      ready: ready(expired),
      focus: { id: "open-register-focus", selector: register, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-expired-first", chapter: "Expired entries first",
      caption: "The pilot sync exception has expired and appears first. Open its source record when the owner needs to make a new decision.",
      action: "Show the expired state and the linked source title.",
      ready: ready(expired),
      focus: { id: "review-expired-first-focus", selector: expired, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "filter-expired", chapter: "Filter the register",
      caption: "Use Expired only to isolate the re-review queue. Clearing the filter brings the currently accepted records back into view.",
      action: "Filter to the one expired record.",
      ready: ready(expiredCount),
      focus: { id: "filter-expired-focus", selector: expired, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-audit-trail", chapter: "Audit trail",
      caption: "The Audit Log records who made the decision and when. Use the record link to find the context for the exception.",
      action: "Point to the Audit Log link in the register.",
      ready: ready(registerHeading),
      focus: { id: "find-audit-trail-focus", selector: audit, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-register",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("find-customization-form", undefined, () => holdView(page, form))
  await step("read-active-record", undefined, () => holdView(page, active))
  await step("open-register", async () => {
    await click(page.getByRole("link", { name: "Accepted deviations", exact: true }), "Open Accepted deviations")
  }, () => holdView(page, register))
  await step("review-expired-first", undefined, () => holdView(page, expired))
  await step("filter-expired", async () => {
    await click(page.getByLabel("Expired only"), "Show expired deviations only")
  }, () => holdView(page, expired))
  await step("find-audit-trail", undefined, () => holdView(page, audit))
}
