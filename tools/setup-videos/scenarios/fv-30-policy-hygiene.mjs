import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadPolicyHygieneFixture as loadFixture } from "../lib/fixtures/policy-hygiene.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const scan = "section[aria-label=\"Latest hygiene scan\"]"
const catalog = "section[aria-label=\"Latest hygiene scan\"] :text-matches(\"^Settings Catalog: checked\")"
const classification = 'section[aria-label="Hygiene findings"] label:has(> select > option[value="possible"])'
const deprecated = "section[aria-label=\"Hygiene findings\"] li:has(> button :text-is(\"Deprecated legacy browser setting\"))"
const candidate = "section[aria-label=\"Hygiene findings\"] li:has(> button :text-is(\"Possible idle timeout conflict\"))"
const rationale = "section[aria-label=\"Hygiene findings\"] div:has(> label > textarea)"

const deprecatedDetail = deprecated + ' :text-is("Affected objects")'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-30",
  slug: "fv-30-policy-hygiene",
  title: "Explore policy conflicts and hygiene",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "policy-hygiene",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hygiene/HygieneTab.tsx",
    "src/renderer/features/hygiene/FindingDetail.tsx",
    "src/renderer/features/hygiene/FleetSummary.tsx",
    "src/renderer/features/hygiene/ScanSummary.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated hygiene findings",
    transcriptLine: "The scan evidence, catalog check, and findings are simulated. No review decision was saved and nothing was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Explore policy conflicts and hygiene",
    subtitleLines: ["Read scan coverage, separate confirmed findings from candidates, and inspect evidence."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Record a review decision when ready",
    subtitleLines: ["Check targeting and document the reason on the finding that you reviewed."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "read-scan", chapter: "Scan coverage",
      caption: "Conflicts and hygiene lists findings from a specific backup. Check which policy types were collected and whether group references were read.",
      action: "Show the report for the latest saved scan.",
      ready: ready(catalog),
      focus: { id: "read-scan-focus", selector: scan, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-catalog-check", chapter: "Settings Catalog check",
      caption: "The catalog status shows when deprecated definitions were checked. The rule applies only to definitions the scan could read.",
      action: "Point to the completed Settings Catalog check.",
      ready: ready(catalog),
      focus: { id: "read-catalog-check-focus", selector: catalog, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "filter-definite", chapter: "Definite findings",
      caption: "Filter to Definite to see configuration evidence from the backup, including deprecated settings, unassigned policies, and broken references.",
      action: "Switch classification to Definite.",
      ready: ready(deprecated),
      focus: { id: "filter-definite-focus", selector: classification, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-deprecated", chapter: "Affected setting",
      caption: "Open the deprecated setting to see the affected kiosk profile, its value, and the backup that provided the evidence.",
      action: "Expand the deprecated finding and wait for its evidence.",
      ready: ready(deprecatedDetail),
      focus: { id: "inspect-deprecated-focus", selector: deprecated, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-candidate", chapter: "Possible overlap",
      caption: "A possible conflict needs group, filter, or device context. Compare the two observed values before reviewing the targeting.",
      action: "Filter to Possible and expand the timeout conflict.",
      ready: ready(rationale),
      focus: { id: "inspect-candidate-focus", selector: candidate, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "draft-review", chapter: "Review rationale",
      caption: "Acknowledge records a review. Mark as false positive requires a reason. Check the targeting before submitting either decision.",
      action: "Draft a fictional reason without submitting the review.",
      ready: ready(rationale),
      focus: { id: "draft-review-focus", selector: rationale, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-scan",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("read-scan", undefined, () => holdView(page, scan))
  await step("read-catalog-check", undefined, () => holdView(page, catalog))
  await step("filter-definite", async () => {
    await page.locator(classification).getByRole("combobox").selectOption("definite")
  }, () => holdView(page, classification))
  await step("inspect-deprecated", async () => {
    await click(page.locator(deprecated).locator("button[aria-expanded]"), "Open the deprecated setting")
  }, () => holdView(page, deprecated))
  await step("inspect-candidate", async () => {
    await page.locator(classification).getByRole("combobox").selectOption("possible")
    await click(page.locator(candidate).locator("button[aria-expanded]"), "Open the possible conflict")
  }, () => holdView(page, candidate))
  await step("draft-review", async () => {
    await page.getByLabel("Note or false positive reason").fill("Confirm kiosk and workstation targeting with Demo Workplace Team.")
  }, () => holdView(page, rationale))
}
