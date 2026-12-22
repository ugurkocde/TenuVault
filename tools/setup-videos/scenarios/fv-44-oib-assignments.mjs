import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadOibAssignmentsFixture as loadFixture } from "../lib/fixtures/oib-manage.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-44",
  slug: "fv-44-oib-assignments",
  title: "Manage OpenIntuneBaseline assignments",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-manage",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/oib/ManageAssignments.tsx",
    "src/renderer/components/oib/ManageAssignmentsRows.ts",
    "src/renderer/components/oib/AssignmentEditor.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Manage OpenIntuneBaseline assignments",
    subtitleLines: ["Find deployed OIB policies, add a group, and compare the assignments."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check every assignment first",
    subtitleLines: ["The review shows each policy now and after the change, before anything is assigned."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Choose a platform",
      caption: "Open Assignments under Manage and choose the platform. Here, Windows.",
      action: "Select Windows on the Platforms step.",
      ready: ready("heading", "Platforms"), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-policies", chapter: "Find deployed policies",
      caption: "Find deployed policies lists the OIB policies in the tenant, each marked as a device or user policy.",
      action: "Find the deployed Windows policies.",
      ready: ready("button", "Select all (4)"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "filter-device", chapter: "Filter device policies",
      caption: "Filter on Device, then Select all selects only the policies shown.",
      action: "Filter the list on device policies and select them.",
      ready: ready("button", "Review assignment changes (3)"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-current", chapter: "Read the current assignments",
      caption: "The review reads each policy’s current assignments. Add keeps them and adds the groups you choose.",
      action: "Open the review and read the current assignments.",
      ready: ready("heading", "Review the assignments"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "add-group", chapter: "Add a device group",
      caption: "Search for a device group and select it. Each policy shows its assignments now and after the change.",
      action: "Add Contoso Pilot Devices and compare the assignments.",
      ready: ready("textbox", "Device groups"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "confirm", chapter: "Confirm the change",
      caption: "Continue to confirm the change. It backs up the affected policy types first, and nothing changes if that fails.",
      action: "Open the confirmation and stop before assigning.",
      ready: ready("heading", "Confirm the assignment change"), holdSeconds: 3, resultProvenance: "fixture",
    },
  ],
  posterStep: "add-group",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const flow = page.locator("[data-flow-shell]")

  await step("choose-platform", undefined, async () => {
    const platforms = page.getByRole("group", { name: "Operating systems" })
    await observe()
    await delay(1800)
    await click(platforms.getByRole("button", { name: /^Windows(?! 365)/ }), "Select Windows")
    await platforms.getByRole("button", { name: /^Windows(?! 365)/, pressed: true }).waitFor()
    await observe()
    await delay(3500)
  })

  await step("find-policies", () => click(button("Find deployed policies"), "Find the deployed policies"), async () => {
    await flow.getByText("4 deployed OIB policies found.", { exact: false }).waitFor()
    await observe()
    await delay(5500)
  })

  await step("filter-device", async () => {
    await click(button("Device (3)"), "Show device policies")
    await delay(1200)
    await click(button("Select all (3)"), "Select the device policies")
  }, async () => {
    await observe()
    await delay(4500)
  })

  await step("read-current", () => click(button("Review assignment changes (3)"), "Open the assignment review"), async () => {
    const preview = flow.getByRole("heading", { name: "Current and new assignments" })
    await flow.getByText("Reading the current assignments…").waitFor({ state: "detached" }).catch(() => {})
    await observe()
    await delay(2500)
    await smoothScrollTo(page, preview)
    await flow.getByText(/^Now: Contoso Windows Devices/).first().waitFor()
    await observe()
    await delay(3500)
  })

  await step("add-group", async () => {
    await smoothScrollTo(page, flow.getByRole("region", { name: "Groups" }))
  }, async () => {
    const groups = flow.getByRole("region", { name: "Groups" })
    const search = groups.getByRole("textbox", { name: "Device groups", exact: true })
    await observe()
    await delay(1500)
    await search.fill("Contoso Pilot")
    await click(groups.getByRole("button", { name: /^Contoso Pilot Devices\b/ }), "Select Contoso Pilot Devices")
    await groups.getByRole("list", { name: "Device groups", exact: true }).getByText("Contoso Pilot Devices", { exact: true }).waitFor()
    await observe()
    await delay(2000)
    await smoothScrollTo(page, flow.getByRole("heading", { name: "Current and new assignments" }))
    await flow.getByText(/^After: Contoso Windows Devices; Contoso Pilot Devices/).first().waitFor()
    await observe()
    await delay(5000)
  })

  await step("confirm", () => click(button("Continue"), "Continue to the confirmation"), async () => {
    await observe()
    await delay(6000)
  })
}
