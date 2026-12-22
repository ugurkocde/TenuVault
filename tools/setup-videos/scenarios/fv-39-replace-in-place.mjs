import { setTimeout as delay } from "node:timers/promises"
import { acceptChangeDisclaimer, captureLiveDesktopScenario, onboardLabTenant, waitBetweenSteps } from "../lib/live-electron-host.mjs"
import { deleteByDisplayName, labGraph } from "../lib/live-lab.mjs"

/** @import { LiveCaptureOptions } from "./registry.mjs" */
/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { LabCredentials } from "../lib/live-lab.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** The disposable policy and group: setup creates them, the recording changes and restores them, cleanup deletes them. */
const POLICY = "WIN - Defender antivirus"
const GROUP = "Windows pilot devices"
const CONFIGURATIONS = "/deviceManagement/deviceConfigurations"
/** @param {string} role @param {string} name @param {number} [timeoutMs] @returns {ReadyAnchor} */
const ready = (role, name, timeoutMs = 30_000) => ({ role: { role, name }, timeoutMs, dismissHover: true })
const main = { selector: "main", crop16x9: false, padding: 24 }

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-39",
  slug: "fv-39-replace-in-place",
  title: "Replace a policy and restore its assignments",
  mode: "live",
  liveAdapter: "tenuvault-lab",
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/app/portal/backup/page.tsx",
    "src/main/api/plan-gates.ts",
    "docs-site/src/content/docs/restore/modes.md",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Replace a policy in place",
    subtitleLines: ["Put a changed policy back to its backed-up version and restore its assignments."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Changes reach devices at check-in",
    subtitleLines: ["Run a backup first when you may want the current version back."], durationSeconds: 5,
  },
  steps: [
    {
      id: "choose-item", chapter: "Choose the changed policy",
      caption: "The policy was changed and unassigned after the last backup. Select it in that backup.",
      action: "Choose the latest backup and select the changed policy.",
      ready: ready("heading", "Choose a backup"),
      focus: { id: "restore-items", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "replace-options", chapter: "Replace in place",
      caption: "Choose Replace in place, and separately decide to restore the assignments.",
      action: "Choose Replace in place and turn on Restore assignments.",
      ready: ready("heading", "How to restore"),
      focus: { id: "restore-options", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "overwrite-preview", chapter: "Review the overwrite",
      caption: "The review checks the tenant as it is now and names what will be overwritten.",
      action: "Review the overwrite preview and confirm it.",
      ready: ready("heading", "Review"),
      focus: { id: "restore-review", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "restore-finished", chapter: "Restore finished",
      caption: "The policy is back to its backed-up settings, assigned to the same group again.",
      action: "Show the finished restore.",
      ready: ready("heading", "Restore finished", 120_000),
      focus: { id: "restore-result", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
  ],
  posterStep: "overwrite-preview",
}

/** @param {{ lab: LabCredentials }} context */
async function setup({ lab }) {
  const graph = labGraph(lab)
  await removeLeftovers(graph)
  const group = await graph.request("POST", "/groups", {
    displayName: GROUP, mailEnabled: false, mailNickname: "windows-pilot-devices-" + Date.now().toString(36), securityEnabled: true,
    description: "Pilot devices for Windows policies.",
  }, { version: "v1.0" })
  const policy = await graph.request("POST", CONFIGURATIONS, {
    "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", displayName: POLICY,
    description: "Microsoft Defender Antivirus protection for Windows devices.",
    defenderRequireRealTimeMonitoring: true, defenderRequireCloudProtection: true, defenderRequireBehaviorMonitoring: true,
    defenderScanDownloads: true, defenderCloudBlockLevel: "high",
  })
  await graph.request("POST", `${CONFIGURATIONS}/${policy.id}/assign`, {
    assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group.id } }],
  })
  return { policyId: policy.id, groupId: group.id }
}

/** @param {ReturnType<typeof labGraph>} graph @param {(line: string) => void} [log] */
async function removeLeftovers(graph, log) {
  await deleteByDisplayName(graph, CONFIGURATIONS, [POLICY, "[Restored] " + POLICY], log)
  await deleteByDisplayName(graph, "/groups", [GROUP], log, "v1.0")
}

/** @param {{ lab: LabCredentials, log: (line: string) => void }} context */
async function cleanup({ lab, log }) {
  await removeLeftovers(labGraph(lab), log)
}

/** @param {CaptureContext & { host: import("../lib/live-electron-host.mjs").LiveHost, setup: unknown }} context */
export async function runSteps({ page, step, click, observe, host, setup: created }) {
  const { policyId, groupId } = /** @type {{ policyId: string, groupId: string }} */ (created)
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  await step("choose-item", undefined, async () => {
    await observe()
    await delay(2500)
    await page.getByText(/\d+ items, /).first().hover()
    await delay(1500)
    await click(page.getByText(/\d+ items, /).first(), "Choose the latest backup")
    const search = page.getByPlaceholder("Search by name or type")
    await click(search, "Search the backup")
    await search.pressSequentially("Defender antivirus", { delay: 70 })
    const item = page.getByRole("checkbox", { name: POLICY })
    await item.waitFor()
    await observe()
    await delay(1000)
    await click(item, "Select the changed policy")
    await observe()
    await delay(2500)
  })

  await step("replace-options", () => click(page.getByRole("button", { name: /^Next/ }), "Continue to the restore options"), async () => {
    await observe()
    await delay(1200)
    await page.getByRole("radio", { name: /^Create copies/ }).hover()
    await delay(1500)
    await click(page.getByRole("radio", { name: /^Replace in place/ }), "Choose Replace in place")
    await observe()
    await delay(2500)
    await click(page.getByRole("checkbox", { name: /^Restore assignments/ }), "Restore the assignments too")
    await observe()
    await delay(3000)
  })

  await step("overwrite-preview", () => click(page.getByRole("button", { name: /^Review/ }).last(), "Review the plan"), async () => {
    await page.getByText("1 to overwrite").waitFor()
    await observe()
    await delay(2000)
    await page.getByText(POLICY).first().hover()
    await delay(2500)
    await click(page.getByRole("checkbox", { name: /^I understand that 1 item/ }), "Confirm the overwrite")
    await observe()
    await delay(1200)
    await click(button("Restore 1 item"), "Restore the item")
  })
  await waitBetweenSteps(page, () => page.getByRole("heading", { name: "Restore finished" }).isVisible(), 120_000, "the restore")

  await step("restore-finished", undefined, async () => {
    await page.getByText("Put back to the backed-up version").waitFor()
    await observe()
    await delay(3500)
    await page.getByText("Open in Intune").first().hover()
    await delay(3500)
  })

  // The recorded outcome is real: read it back before the video is kept.
  const graph = labGraph(host.lab)
  const policy = await graph.request("GET", `${CONFIGURATIONS}/${policyId}`)
  const assignments = await graph.request("GET", `${CONFIGURATIONS}/${policyId}/assignments`)
  if (policy.defenderCloudBlockLevel !== "high" || !policy.defenderRequireCloudProtection) throw new Error("The restored policy does not have its backed-up settings.")
  if (!assignments.value.some((/** @type {{ target?: { groupId?: string } }} */ a) => a.target?.groupId === groupId)) throw new Error("The restore did not put the assignment back.")
}

/** @param {LiveCaptureOptions} options */
export function capture({ outputDir, signal }) {
  return captureLiveDesktopScenario({
    spec: scenario, outputDir, signal, setup, cleanup, runSteps,
    prepare: async (host, created) => {
      const { policyId } = /** @type {{ policyId: string }} */ (created)
      await onboardLabTenant(host, { licensed: true })
      // After the backup, someone weakens the policy and removes its assignment.
      const graph = labGraph(host.lab)
      await graph.request("PATCH", `${CONFIGURATIONS}/${policyId}`, {
        "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", defenderCloudBlockLevel: "notConfigured", defenderRequireCloudProtection: false,
      })
      await graph.request("POST", `${CONFIGURATIONS}/${policyId}/assign`, { assignments: [] })
      await acceptChangeDisclaimer(host)
      await host.page.evaluate(() => { location.hash = "#/portal/backup?tab=restore" })
      await host.page.getByRole("heading", { name: "Choose a backup" }).waitFor({ timeout: 30_000 })
    },
  })
}
