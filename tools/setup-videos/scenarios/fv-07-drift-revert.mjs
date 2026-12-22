import { setTimeout as delay } from "node:timers/promises"
import { acceptChangeDisclaimer, captureLiveDesktopScenario, onboardLabTenant, runAppBackup, waitBetweenSteps } from "../lib/live-electron-host.mjs"
import { deleteByDisplayName, labGraph } from "../lib/live-lab.mjs"

/** @import { LiveCaptureOptions } from "./registry.mjs" */
/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { LabCredentials } from "../lib/live-lab.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** The disposable policy: setup creates it, it drifts between two backups, the recording reverts it, cleanup deletes it. */
const POLICY = "WIN - Defender antivirus"
const CONFIGURATIONS = "/deviceManagement/deviceConfigurations"
/** @param {string} role @param {string} name @param {number} [timeoutMs] @returns {ReadyAnchor} */
const ready = (role, name, timeoutMs = 30_000) => ({ role: { role, name }, timeoutMs, dismissHover: true })
const main = { selector: "main", crop16x9: false, padding: 24 }

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-07",
  slug: "fv-07-drift-revert",
  title: "Find drift and revert a policy",
  mode: "live",
  liveAdapter: "tenuvault-lab",
  theme: "app-charcoal-coral",
  expectedDialogs: ["Revert to Previous Version", "Reverting Policy"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/App.tsx",
    "docs-site/src/content/docs/drift.md",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Find drift and revert it",
    subtitleLines: ["Compare two backups, read the setting-level change, and put the policy back."], durationSeconds: 5,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Reverted at the next check-in",
    subtitleLines: ["Assignments stay as they are. Run a backup to record the reverted state."], durationSeconds: 6,
  },
  steps: [
    {
      id: "compare-backups", chapter: "Compare two backups",
      caption: "In Drift Detection, compare the older backup with the newer one.",
      action: "Compare the two latest backups.",
      ready: ready("heading", "Drift Detection"),
      focus: { id: "drift-compare", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "inspect-change", chapter: "Read the change",
      caption: "Open the modified policy to see each changed setting, before and after.",
      action: "Expand the drifted policy and read its changed settings.",
      ready: { text: "1 modified", timeoutMs: 120_000 },
      focus: { id: "drift-change", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "revert", chapter: "Revert the policy",
      caption: "Revert puts the backed-up settings back. Assignments stay as they are.",
      action: "Revert the policy and confirm.",
      ready: ready("button", "Revert policy"),
      focus: { id: "drift-revert", selector: '[role="dialog"]', crop16x9: true, padding: 48 },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "reverted", chapter: "Reverted",
      caption: "The policy is reverted in Intune and marked Reverted in the drift results.",
      action: "Finish the revert and show the result in the list.",
      ready: { text: "Policy Reverted Successfully!", timeoutMs: 120_000 },
      focus: { id: "drift-reverted", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
  ],
  posterStep: "inspect-change",
}

/** @param {{ lab: LabCredentials }} context */
async function setup({ lab }) {
  const graph = labGraph(lab)
  await deleteByDisplayName(graph, CONFIGURATIONS, [POLICY])
  const policy = await graph.request("POST", CONFIGURATIONS, {
    "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", displayName: POLICY,
    description: "Microsoft Defender Antivirus protection for Windows devices.",
    defenderRequireRealTimeMonitoring: true, defenderRequireCloudProtection: true, defenderCloudBlockLevel: "high",
  })
  return { policyId: policy.id }
}

/** @param {{ lab: LabCredentials, log: (line: string) => void }} context */
async function cleanup({ lab, log }) {
  await deleteByDisplayName(labGraph(lab), CONFIGURATIONS, [POLICY, "[Restored] " + POLICY], log)
}

/** @param {CaptureContext & { host: import("../lib/live-electron-host.mjs").LiveHost, setup: unknown }} context */
export async function runSteps({ page, step, click, observe, host, setup: created }) {
  const { policyId } = /** @type {{ policyId: string }} */ (created)
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  await step("compare-backups", undefined, async () => {
    await observe()
    await delay(4000)
    const pickers = page.locator("main button").filter({ hasText: /, Manual$/ })
    await pickers.first().hover()
    await delay(1500)
    await pickers.nth(1).hover()
    await delay(1500)
    await click(button("Compare"), "Compare the backups")
  })

  await step("inspect-change", undefined, async () => {
    await observe()
    await delay(2000)
    await page.getByText("1 modified").hover()
    await delay(1500)
    await click(page.getByText(POLICY).first(), "Open the modified policy")
    await page.getByText("Changed settings").first().waitFor()
    await observe()
    await delay(3000)
    await page.getByText("Before: high").first().hover()
    await delay(2500)
    await page.getByText("Restore previous version as copy").first().hover()
    await delay(2000)
  })

  await step("revert", () => click(button("Revert"), "Revert the policy"), async () => {
    const dialog = page.getByRole("dialog", { name: "Revert to Previous Version" })
    await dialog.waitFor()
    await observe()
    await delay(4000)
    await click(dialog.getByRole("button", { name: "Revert policy" }), "Confirm the revert")
  })
  await waitBetweenSteps(page, () => page.getByText("Policy Reverted Successfully!").isVisible(), 120_000, "the revert")

  await step("reverted", undefined, async () => {
    await observe()
    await delay(2500)
    await click(button("Done"), "Close the revert")
    await page.getByText(/^Reverted/).first().waitFor()
    await observe()
    await delay(2000)
    await page.getByText(/^Reverted/).first().hover()
    await delay(3000)
  })

  const policy = await labGraph(host.lab).request("GET", `${CONFIGURATIONS}/${policyId}`)
  if (policy.defenderCloudBlockLevel !== "high" || !policy.defenderRequireCloudProtection) throw new Error("The reverted policy does not have its backed-up settings.")
}

/** @param {LiveCaptureOptions} options */
export function capture({ outputDir, signal }) {
  return captureLiveDesktopScenario({
    spec: scenario, outputDir, signal, setup, cleanup, runSteps,
    prepare: async (host, created) => {
      const { policyId } = /** @type {{ policyId: string }} */ (created)
      await onboardLabTenant(host, { licensed: true })
      await acceptChangeDisclaimer(host)
      // Someone weakens the policy in Intune; the next backup records the drift.
      await labGraph(host.lab).request("PATCH", `${CONFIGURATIONS}/${policyId}`, {
        "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", defenderCloudBlockLevel: "notConfigured", defenderRequireCloudProtection: false,
      })
      await runAppBackup(host)
      await host.page.evaluate(() => { location.hash = "#/portal/drift" })
      await host.page.getByRole("button", { name: "Compare", exact: true }).waitFor({ timeout: 30_000 })
      await host.page.getByText("1 modified").waitFor({ timeout: 120_000 })
      // The finished backup and scan stay in the background activity panels; clear them so they cover nothing.
      for (const clear of await host.page.getByRole("button", { name: "Clear", exact: true }).all()) await clear.click().catch(() => {})
      await waitBetweenSteps(host.page, async () => !await host.page.getByText("Choose a backup", { exact: true }).first().isVisible(), 30_000, "the backups to load")
    },
  })
}
