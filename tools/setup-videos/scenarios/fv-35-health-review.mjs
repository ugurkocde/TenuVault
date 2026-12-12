import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadHealthReviewFixture as loadFixture } from "../lib/fixtures/health-review.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const stale = "[role=\"status\"][aria-label=\"Stale evidence\"]"
const schedule = "[aria-labelledby=\"health-schedule-heading\"]"
const finding = "[aria-labelledby=\"health-findings-heading\"] li:has(:text-is(\"Backup overdue\"))"
const endpoint = "[aria-labelledby=\"health-endpoints-heading\"] li:has(:text-is(\"Demo operations webhook\"))"
const payload = "[role=\"dialog\"] pre"
const sent = "[aria-labelledby=\"health-endpoints-heading\"] p:text-matches(\"^Last delivery succeeded\")"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-35",
  slug: "fv-35-health-review",
  title: "Review operations health and opt-in notifications",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "health-review",
  expectedDialogs: ["Payload preview"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/health-review/HealthReviewTab.tsx",
    "src/renderer/features/health-review/FindingsList.tsx",
    "src/renderer/features/health-review/EndpointsPanel.tsx",
    "src/renderer/features/health-review/PortfolioHealth.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated delivery",
    transcriptLine: "The review, findings, webhook payload, and stored test-delivery result are simulated. Nothing was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review operations health and opt-in notifications",
    subtitleLines: ["Check scheduled review readiness, read findings, and inspect webhook metadata."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Preview an endpoint payload before sending",
    subtitleLines: ["Check the severity and identity options and use an endpoint your organization controls."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "read-evidence-age", chapter: "Evidence and readiness",
      caption: "Health Review separates when the review ran from when its evidence was collected. Stale evidence points you back to the owning screen.",
      action: "Show the stale-evidence notice.",
      ready: ready(stale),
      focus: { id: "read-evidence-age-focus", selector: stale, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-schedule", chapter: "Review schedule",
      caption: "The example runs every 24 hours. Review on a schedule controls its cadence, and Review now starts a check from the desktop.",
      action: "Show the saved schedule and review controls.",
      ready: ready(schedule),
      focus: { id: "review-schedule-focus", selector: schedule, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-findings", chapter: "Investigate findings",
      caption: "Triage overdue backups alongside pending baseline upgrades, hygiene findings, and expired deviations. Open each source to investigate the evidence.",
      action: "Show the overdue backup finding and its owner.",
      ready: ready(finding),
      focus: { id: "inspect-findings-focus", selector: finding, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-webhook", chapter: "Opt-in webhook",
      caption: "Notifications remain off until you add an endpoint. This fictional webhook uses a severity threshold and leaves tenant names and raw IDs out.",
      action: "Show the configured webhook, its metadata options, and test control.",
      ready: ready(endpoint),
      focus: { id: "inspect-webhook-focus", selector: endpoint, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "preview-payload", chapter: "Metadata preview",
      caption: "Review the JSON payload before sending. It shows counts, finding keys, severities, and timestamps while omitting tenant identity and policy content.",
      action: "Open the local payload preview.",
      ready: ready(payload),
      focus: { id: "preview-payload-focus", selector: payload, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-test-delivery", chapter: "Test delivery status",
      caption: "Send test checks the configured endpoint in a real setup. This stored simulated test illustrates where the last delivery result appears.",
      action: "Close the preview and show the sample delivery result and Send test control.",
      ready: ready(sent),
      focus: { id: "review-test-delivery-focus", selector: endpoint, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "inspect-webhook",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("read-evidence-age", undefined, () => holdView(page, stale))
  await step("review-schedule", undefined, () => holdView(page, schedule))
  await step("inspect-findings", undefined, () => holdView(page, finding))
  await step("inspect-webhook", undefined, () => holdView(page, endpoint))
  await step("preview-payload", async () => {
    await click(page.getByRole("button", { name: "Preview payload", exact: true }), "Open Preview payload")
  }, () => holdView(page, payload))
  await step("review-test-delivery", async () => {
    await page.keyboard.press("Escape")
  }, () => holdView(page, endpoint))
}
