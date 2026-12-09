import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadOibDeploymentFixture as loadFixture } from "../lib/fixtures/oib-deployment.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @returns {FocusAnchor} */
function verticalFocus(id, selector) {
  return { id, selector, crop16x9: false, crop9x16: true, highlight: false, padding: 18 }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-11",
  slug: "fv-11-oib-deployment",
  title: "Review an OpenIntuneBaseline deployment",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-deployment",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["choose-platform", "inspect-policies", "review-deployment", "review-pilot-group"],
  },
  sourceAnchors: [
    "src/renderer/pages/OibPage.tsx",
    "src/renderer/components/oib/NewDeployment.tsx",
    "src/renderer/components/oib/Versions.tsx",
    "src/renderer/components/oib/ReviewDeploy.tsx",
    "src/renderer/components/oib/AssignmentEditor.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated baseline review",
    transcriptLine: "Silent walkthrough using a simulated release, tenant comparison, and group directory. The walkthrough ends at review. No policies or assignments are deployed.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review an OpenIntuneBaseline deployment",
    subtitleLines: ["Select a platform and policies, then review the pilot group."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check the plan before deploying",
    subtitleLines: ["Verify the release, policy list, backup choice, and pilot assignment."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Select a platform",
      caption: "In New Deployment, choose the platform to review. Here, we’ll prepare macOS policies.",
      action: "Select macOS and show the selected platform.",
      ready: ready("heading", "Platforms"),
      focus: verticalFocus("oib-platform-choice", '[role="group"][aria-label="Operating systems"] button:has-text("macOS")'),
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-release", chapter: "Check the platform release",
      caption: "Open Change versions to check which release is selected for macOS.",
      action: "Inspect the selected synthetic release and return to platform selection.",
      ready: ready("button", "Done"), holdSeconds: 3, resultProvenance: "fixture",
    },
    {
      id: "choose-policy-types", chapter: "Review policy types",
      caption: "Review the policy types available for this release. Keep Settings Catalog and Compliance Policies selected.",
      action: "Review the available types returned by the offline release and tenant comparison.",
      ready: ready("heading", "Policy types"),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "inspect-policies", chapter: "Check the policy selection",
      caption: "Review the policies marked New. Existing policies are listed separately and cannot be selected here.",
      action: "Inspect the two new policies and the existing compliance policy.",
      ready: ready("button", "Review deployment (2)"),
      focus: verticalFocus("oib-policy-list", '[data-flow-shell] ul:has-text("Disk Encryption")'),
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "review-deployment", chapter: "Review the deployment plan",
      caption: "Open Review deployment. Expand the policy list and check the version and backup choice.",
      action: "Open the deployment review and expand the proposed policy list.",
      ready: ready("heading", "Review the deployment"),
      focus: verticalFocus("oib-review-summary", '[data-flow-shell] dl'),
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "review-pilot-group", chapter: "Choose a pilot group",
      caption: "Choose a device pilot group for the new policies. The walkthrough ends here, on review.",
      action: "Choose the synthetic macOS pilot group and stop on the review screen.",
      ready: ready("heading", "Assignments for new policies"),
      focus: verticalFocus("oib-pilot-assignment", '[aria-labelledby="oib-assignments-heading"]'),
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "review-deployment",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const platform = page.getByRole("group", { name: "Operating systems" })
  const flow = page.locator("[data-flow-shell]")
  const assignments = page.getByRole("region", { name: "Assignments for new policies", exact: true })
  const forward = () => click(button("Continue"), "Continue reviewing the deployment")

  await step("choose-platform", undefined, async () => {
    await observe()
    await delay(2000)
    await click(platform.getByRole("button", { name: /^macOS\b/ }), "Select macOS")
    await platform.getByRole("button", { name: /^macOS\b/, pressed: true }).waitFor()
    await observe()
    await delay(4300)
  })

  await step("inspect-release", () => click(button("Change versions"), "Open the platform version picker"), async () => {
    const release = page.getByRole("combobox", { name: "macOS", exact: true })
    await release.locator('option[value="macos-v2.0"]:checked').waitFor({ state: "attached" })
    await smoothScrollTo(page, release)
    await observe()
    await delay(4200)
    await click(button("Done"), "Keep the selected release")
  })
  await step("choose-policy-types", forward, async () => {
    await flow.getByRole("button", { name: /^Settings Catalog\b/, pressed: true }).waitFor()
    await flow.getByRole("button", { name: /^Compliance Policies\b/, pressed: true }).waitFor()
    await observe()
    await delay(5200)
  })
  await step("inspect-policies", forward, async () => {
    const existing = flow.getByRole("checkbox", { name: /^macOS – Device Compliance\b/ })
    await flow.getByRole("checkbox", { name: /^macOS – Disk Encryption\b/, checked: true }).waitFor()
    await flow.getByRole("checkbox", { name: /^macOS – Firewall\b/, checked: true }).waitFor()
    await observe()
    await delay(2400)
    await smoothScrollTo(page, existing)
    await flow.getByText("Already in tenant", { exact: true }).last().waitFor()
    await observe()
    await delay(4200)
  })

  await step("review-deployment", () => click(button("Review deployment (2)"), "Open deployment review"), async () => {
    await observe()
    await delay(2200)
    await click(flow.locator("summary").filter({ hasText: "2 policies are created" }), "Expand the new policy names")
    await flow.getByRole("listitem").filter({ hasText: "macOS – Disk Encryption" }).waitFor()
    await observe()
    await delay(4100)
  })

  await step("review-pilot-group", async () => {
    await smoothScrollTo(page, assignments.getByRole("heading", { name: "Assignments for new policies", exact: true }))
  }, async () => {
    const search = assignments.getByRole("textbox", { name: "Device groups", exact: true })
    await smoothScrollTo(page, search)
    await observe()
    await delay(2000)
    await search.fill("macOS Pilot")
    await click(assignments.getByRole("button", { name: /^macOS Pilot Devices\b/ }), "Select the demo pilot group")
    const groups = assignments.getByRole("list", { name: "Device groups", exact: true })
    await groups.getByText("macOS Pilot Devices", { exact: true }).waitFor()
    await observe()
    await delay(4700)
  })
}
