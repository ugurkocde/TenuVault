import { setTimeout as delay } from "node:timers/promises"
import { acceptChangeDisclaimer, captureLiveDesktopScenario, onboardLabTenant, waitBetweenSteps } from "../lib/live-electron-host.mjs"
import { deleteByDisplayName, labGraph } from "../lib/live-lab.mjs"

/** @import { LiveCaptureOptions } from "./registry.mjs" */
/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { LabCredentials } from "../lib/live-lab.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** Two disposable policies the drill restores. Setup creates them; cleanup deletes them and any drill copy. */
const POLICIES = [
  { displayName: "WIN - Defender antivirus", search: "Defender antivirus", settings: { defenderRequireRealTimeMonitoring: true, defenderRequireCloudProtection: true, defenderCloudBlockLevel: "high" } },
  { displayName: "WIN - Edge security", search: "Edge security", settings: { edgeRequireSmartScreen: true, edgeBlockPopups: true, smartScreenBlockPromptOverride: true } },
]
const CONFIGURATIONS = "/deviceManagement/deviceConfigurations"
/** @param {string} role @param {string} name @param {number} [timeoutMs] @returns {ReadyAnchor} */
const ready = (role, name, timeoutMs = 30_000) => ({ role: { role, name }, timeoutMs, dismissHover: true })
const main = { selector: "main", crop16x9: false, padding: 24 }

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-17",
  slug: "fv-17-recovery-drill",
  title: "Run a recovery drill",
  mode: "live",
  liveAdapter: "tenuvault-lab",
  theme: "app-charcoal-coral",
  expectedDialogs: ["Delete drill copies?"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/app/portal/backup/page.tsx",
    "docs-site/src/content/docs/restore/recovery-drill.md",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Run a recovery drill",
    subtitleLines: ["Restore unassigned copies, time them, check them, and keep the evidence."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Keep the drill as evidence",
    subtitleLines: ["Save the PDF log for your recovery plan, then delete the drill copies."], durationSeconds: 5,
  },
  steps: [
    {
      id: "drill-backup", chapter: "Backup and target",
      caption: "In Recovery drill, choose the backup to recover from and where the copies go.",
      action: "Show the drill's backup and target, then choose items.",
      ready: { text: "Choose the backup to recover from and where the copies go.", timeoutMs: 30_000, dismissHover: true },
      focus: { id: "drill-start", ...main },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "drill-items", chapter: "Pick the items",
      caption: "Pick up to 50 Intune items. Each is restored as an unassigned [Drill] copy.",
      action: "Filter and select the two policies to drill.",
      ready: { text: "Pick up to 50 Intune items. Each is restored as an unassigned copy named \"[Drill] ...\".", timeoutMs: 30_000, dismissHover: true },
      focus: { id: "drill-pick", ...main },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "drill-result", chapter: "Result and evidence",
      caption: "The drill times the restore, reads every copy back and compares it with the backup.",
      action: "Start the timed drill and review the measured times and the comparison.",
      ready: ready("button", "Start timed drill"),
      focus: { id: "drill-result", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "drill-limits", chapter: "What a drill does not prove",
      caption: "Read what the drill does not prove, and save the PDF log for your recovery plan.",
      action: "Scroll to the drill's limits and the evidence actions.",
      ready: { text: "What this drill does not prove", timeoutMs: 30_000 },
      focus: { id: "drill-limits", ...main },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "drill-cleanup", chapter: "Delete the drill copies",
      caption: "Delete the drill copies. Only the IDs this drill created are removed.",
      action: "Delete the drill copies and confirm.",
      ready: ready("button", "Delete drill copies (2)"),
      focus: { id: "drill-cleanup", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
  ],
  posterStep: "drill-result",
}

/** @param {{ lab: LabCredentials }} context */
async function setup({ lab }) {
  const graph = labGraph(lab)
  await removeLeftovers(graph)
  for (const policy of POLICIES) {
    await graph.request("POST", CONFIGURATIONS, {
      "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", displayName: policy.displayName,
      description: "Windows security settings.", ...policy.settings,
    })
  }
}

/** @param {ReturnType<typeof labGraph>} graph @param {(line: string) => void} [log] */
async function removeLeftovers(graph, log) {
  await deleteByDisplayName(graph, CONFIGURATIONS, POLICIES.flatMap(({ displayName }) => [displayName, "[Drill] " + displayName]), log)
}

/** @param {{ lab: LabCredentials, log: (line: string) => void }} context */
async function cleanup({ lab, log }) {
  await removeLeftovers(labGraph(lab), log)
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  await step("drill-backup", undefined, async () => {
    await observe()
    await delay(3500)
    await button("Choose items").hover()
    await delay(1500)
  })

  await step("drill-items", () => click(button("Choose items"), "Choose items"), async () => {
    await observe()
    await delay(1500)
    const filter = page.getByPlaceholder("Filter by name or type")
    for (const policy of POLICIES) {
      await click(filter, "Filter the backup")
      await filter.fill("")
      await filter.pressSequentially(policy.search, { delay: 60 })
      const item = page.getByRole("checkbox", { name: new RegExp("^" + policy.displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first()
      await item.waitFor()
      await click(item, "Select " + policy.displayName)
      await observe()
      await delay(1500)
    }
    await filter.fill("")
    await page.getByText("2 of 50 selected", { exact: false }).waitFor()
    await observe()
    await delay(1500)
  })

  await step("drill-result", undefined, async () => {
    await observe()
    await delay(1200)
    await click(button("Start timed drill"), "Start the timed drill")
    await page.getByText("Measured times, the comparison and the PDF log for your recovery plan.").waitFor({ timeout: 120_000 })
    await page.getByText("2 of 2 match the backup").waitFor({ timeout: 120_000 })
    await observe()
    await delay(3500)
  })

  await step("drill-limits", undefined, async () => {
    const limits = page.getByText("What this drill does not prove")
    await limits.scrollIntoViewIfNeeded()
    await observe()
    await delay(3500)
    await button("Save PDF log").hover()
    await delay(2000)
  })

  await step("drill-cleanup", undefined, async () => {
    await observe()
    await click(button("Delete drill copies (2)"), "Delete the drill copies")
    const dialog = page.locator('[role="dialog"], [role="alertdialog"]')
    await dialog.getByRole("button", { name: "Delete 2 copies" }).waitFor()
    await observe()
    await delay(2500)
    await click(dialog.getByRole("button", { name: "Delete 2 copies" }), "Confirm the deletion")
    await dialog.waitFor({ state: "hidden" })
    await observe()
    await delay(2000)
  })
  await waitBetweenSteps(page, async () => !await button("Delete drill copies (2)").isVisible(), 30_000, "the drill copies to be deleted")
}

/** @param {LiveCaptureOptions} options */
export function capture({ outputDir, signal }) {
  return captureLiveDesktopScenario({
    spec: scenario, outputDir, signal, setup, cleanup, runSteps,
    prepare: async host => {
      await onboardLabTenant(host, { licensed: true })
      await acceptChangeDisclaimer(host)
      await host.page.evaluate(() => { location.hash = "#/portal/backup?tab=drill" })
      await host.page.getByText("Choose the backup to recover from and where the copies go.").waitFor({ timeout: 30_000 })
    },
  })
}
