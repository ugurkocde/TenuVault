import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/oib-assignments.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-44",
  slug: "fv-44-oib-assignments",
  title: "Review OpenIntuneBaseline assignment changes",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-assignments",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/oib/ManageAssignments.tsx",
    "src/renderer/components/oib/AssignmentEditor.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated assignments and target groups",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for assignments and target groups.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review OpenIntuneBaseline assignment changes",
    subtitleLines: ["Filter deployed policies and preview their target groups."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Check each policy’s current and proposed targets before applying."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Choose the assignment platform",
      caption: "Start from Assignments and select the platform with the deployed policies.",
      action: "Choose the assignment platform.",
      ready: { selector: "[role=\"group\"][aria-label=\"Operating systems\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-platform", selector: "[role=\"group\"][aria-label=\"Operating systems\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "filter-policies", chapter: "Find the policy to assign",
      caption: "Filter the deployed policy list to the firewall policy.",
      action: "Find the policy to assign.",
      ready: { selector: "main li:has(input[aria-label=\"Select macOS Firewall\"])", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "filter-policies", selector: "main li:has(input[aria-label=\"Select macOS Firewall\"])", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-current", chapter: "Inspect current targets",
      caption: "This policy currently targets Demo Workstations. Add mode retains the existing assignments.",
      action: "Inspect current targets.",
      ready: { selector: "section[aria-labelledby=\"oib-assign-preview\"]:has-text(\"Now: Demo Workstations\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-current", selector: "section[aria-labelledby=\"oib-assign-preview\"]:has-text(\"Now: Demo Workstations\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "draft-group", chapter: "Draft the target change",
      caption: "Add Demo Pilot Devices to preview the new target alongside the current group.",
      action: "Draft the target change.",
      ready: { selector: "section[aria-labelledby=\"oib-assign-preview\"]:has(p:has-text(\"After:\"):has-text(\"Demo Pilot Devices\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "draft-group", selector: "section[aria-labelledby=\"oib-assign-preview\"]:has(p:has-text(\"After:\"):has-text(\"Demo Pilot Devices\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-assignment", chapter: "Review before applying",
      caption: "Compare Now and After and check what will be kept. The demo stops at the confirmation screen.",
      action: "Review before applying.",
      ready: { selector: "h3:text-is(\"Confirm the assignment change\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-assignment", selector: "h3:text-is(\"Confirm the assignment change\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-platform",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("choose-platform", undefined, async () => {
    await page.locator("[role=\"group\"][aria-label=\"Operating systems\"]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("filter-policies", async () => {
    await click(page.getByRole("button", { name: /^macOS/ }), "Find the policy to assign")
    await click(button("Find deployed policies"), "Read the deployed policies")
    await page.getByRole("textbox", { name: "Search policies" }).fill("Firewall")
  }, async () => {
    await page.locator("main li:has(input[aria-label=\"Select macOS Firewall\"])").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("read-current", async () => {
    await click(page.getByRole("checkbox", { name: "Select macOS Firewall" }), "Inspect current targets")
    await click(button("Review assignment changes (1)"), "Open the assignment review")
  }, async () => {
    await page.locator("section[aria-labelledby=\"oib-assign-preview\"]:has-text(\"Now: Demo Workstations\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("draft-group", async () => {
    await page.getByRole("textbox", { name: "Device groups", exact: true }).fill("Demo Pilot")
    await click(page.getByRole("button", { name: /Demo Pilot Devices/ }), "Add the fictional pilot group")
  }, async () => {
    await page.locator("section[aria-labelledby=\"oib-assign-preview\"]:has(p:has-text(\"After:\"):has-text(\"Demo Pilot Devices\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-assignment", async () => {
    await click(button("Continue"), "Review before applying")
  }, async () => {
    await page.locator("h3:text-is(\"Confirm the assignment change\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
