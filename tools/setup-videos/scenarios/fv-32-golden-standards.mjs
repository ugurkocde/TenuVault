import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadGoldenStandardsFixture as loadFixture } from "../lib/fixtures/golden-standards.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const versions = "section[aria-label=\"Golden standards\"] > ul"
const versionDiff = "section[aria-label=\"Golden standards\"] li:text-is(\"Idle timeout changed from 15 to 10 minutes.\")"
const adoptions = "section[aria-label=\"Adoptions\"]"
const mapping = "section[aria-label=\"Adoptions\"] div:has(> select[aria-label=\"Target of Windows workstation security\"])"
const overlay = "section[aria-label=\"Adoptions\"] label:has(> textarea):has-text(\"Overlay\")"
const effective = "section[aria-label=\"Adoptions\"] div:has(> p:text-is(\"Simulated comparison of the effective customer settings.\"))"
const review = "section[aria-label=\"Adoptions\"] section[aria-label=\"Operations\"]"
const portfolio = "section[aria-label=\"Adoption portfolio\"] tbody"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-32",
  slug: "fv-32-golden-standards",
  title: "Review MSP golden standards and adoption",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "golden-standards",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/standards/GoldenStandardsTab.tsx",
    "src/renderer/features/standards/StandardsTab.tsx",
    "src/renderer/features/standards/StandardsLibrary.tsx",
    "src/renderer/features/standards/AdoptionPanel.tsx",
    "src/renderer/features/shared/ChangeSetFlow.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated adoption",
    transcriptLine: "The published versions, customer overlays, adoption review, and MSP portfolio are simulated. No standard or change set was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review MSP golden standards and adoption",
    subtitleLines: ["Compare standard versions and preview how one customer’s configuration would change."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review adoption customer by customer",
    subtitleLines: ["Confirm the effective settings and change set for the selected customer before adoption."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "read-library", chapter: "Versioned library",
      caption: "Golden standards are reusable across MSP customers. Each immutable version records its source, policy count, parameters, and change notes.",
      action: "Show the latest and previous published versions.",
      ready: ready(versions),
      focus: { id: "read-library-focus", selector: versions, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-versions", chapter: "What changed",
      caption: "Open What changed to review the difference between versions. In this example the release shortens the workstation screen lock timeout.",
      action: "Read the version diff.",
      ready: ready(versionDiff),
      focus: { id: "compare-versions-focus", selector: versionDiff, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-customer-overlay", chapter: "Customer overlay",
      caption: "The adoption keeps tenant policy mappings and parameters beside an overlay. This exception records its approver, reason, and expiry.",
      action: "Open Contoso’s adoption and inspect the saved overlay.",
      ready: ready(mapping),
      focus: { id: "inspect-customer-overlay-focus", selector: overlay, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "preview-effective-settings", chapter: "Effective settings",
      caption: "Preview combines version 2 with the customer’s configuration. Check the affected policy and the exact setting change proposed.",
      action: "Open the simulated effective settings preview.",
      ready: ready(effective),
      focus: { id: "preview-effective-settings-focus", selector: effective, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-adoption-review", chapter: "Reviewed change set",
      caption: "Adoption goes through a change set review. The stored example shows the policy operation that a reviewer would inspect.",
      action: "Show the operations in a separate sample review.",
      ready: ready(review),
      focus: { id: "find-adoption-review-focus", selector: review, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-adoption-state", chapter: "Portfolio adoption status",
      caption: "The portfolio shows which customers have adopted the latest version, which have an upgrade pending, and which are still in draft.",
      action: "Load the three fictional adoption states.",
      ready: ready(portfolio),
      focus: { id: "compare-adoption-state-focus", selector: portfolio, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "compare-versions",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("read-library", undefined, () => holdView(page, versions))
  await step("compare-versions", async () => {
    await click(page.getByRole("button", { name: "What changed", exact: true }), "Open What changed")
  }, () => holdView(page, versionDiff))
  await step("inspect-customer-overlay", async () => {
    await click(page.locator(adoptions).getByRole("button", { name: /Contoso workstation adoption/ }), "Open the Contoso adoption")
  }, () => holdView(page, overlay))
  await step("preview-effective-settings", async () => {
    await click(page.getByRole("button", { name: "Preview effective settings", exact: true }), "Open Preview effective settings")
  }, () => holdView(page, effective))
  await step("find-adoption-review", undefined, () => holdView(page, review))
  await step("compare-adoption-state", async () => {
    await click(page.getByRole("button", { name: "Load portfolio", exact: true }), "Open Load portfolio")
  }, () => holdView(page, portfolio))
}
