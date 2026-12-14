import { setTimeout as delay } from "node:timers/promises"
import { captureLiveDesktopScenario, onboardLabTenant, waitBetweenSteps } from "../lib/live-electron-host.mjs"
import { labGraph } from "../lib/live-lab.mjs"

/** @import { LiveCaptureOptions } from "./registry.mjs" */
/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { LabCredentials } from "../lib/live-lab.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** The disposable policy this walkthrough backs up and restores. Setup creates it; cleanup deletes it and its copy. */
const POLICY = "WIN - Device lock and Defender"
const COPY = "[Restored] " + POLICY
/** @param {string} role @param {string} name @param {number} [timeoutMs] @returns {ReadyAnchor} */
const ready = (role, name, timeoutMs = 30_000) => ({ role: { role, name }, timeoutMs, dismissHover: true })

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-06",
  slug: "fv-06-restore-copy",
  title: "Restore a policy as a copy",
  mode: "live",
  liveAdapter: "tenuvault-lab",
  theme: "app-charcoal-coral",
  expectedDialogs: ["Before you change this tenant"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/app/portal/backup/page.tsx",
    "src/shared/disclaimer.ts",
    "src/main/api/plan-gates.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Restore a policy as a copy",
    subtitleLines: ["Pick a backup and an item, review the plan, and restore an unassigned copy."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check the copy before you assign it",
    subtitleLines: ["The copy is unassigned. Open it in Intune and compare it with the current policy."], durationSeconds: 5,
  },
  steps: [
    {
      id: "choose-backup", chapter: "Choose a backup",
      caption: "In Backup & Restore, open Restore and choose the backup to restore from.",
      action: "Open the Restore tab and point at the latest backup.",
      ready: ready("heading", "Choose a backup"),
      focus: { id: "restore-wizard", selector: "main", crop16x9: false, padding: 24 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "choose-item", chapter: "Choose what to restore",
      caption: "Search the backup and select the policy. Community restores one item at a time.",
      action: "Search for the policy and select it.",
      ready: ready("heading", "Choose what to restore"),
      focus: { id: "restore-items", selector: "main", crop16x9: false, padding: 24 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "choose-method", chapter: "How to restore",
      caption: "Create copies leaves everything that exists untouched and adds a [Restored] copy.",
      action: "Show the restore methods and keep Create copies.",
      ready: ready("heading", "How to restore"),
      focus: { id: "restore-options", selector: "main", crop16x9: false, padding: 24 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "review", chapter: "Review the plan",
      caption: "Review the plan: one new copy, created unassigned next to the current policy.",
      action: "Review the restore plan.",
      ready: ready("heading", "Review"),
      focus: { id: "restore-review", selector: "main", crop16x9: false, padding: 24 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "accept-first-change", chapter: "Before the first change",
      caption: "Before TenuVault first changes a tenant, read and accept the disclaimer once.",
      action: "Restore the item and accept the once-per-tenant disclaimer.",
      ready: { text: "Before you change this tenant", timeoutMs: 30_000 },
      focus: { id: "disclaimer", selector: '[role="dialog"]', crop16x9: true, padding: 40 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "restore-finished", chapter: "Restore finished",
      caption: "The copy is created in Intune. Open it there to check it before you assign it.",
      action: "Show the finished restore and its Open in Intune link.",
      ready: ready("heading", "Restore finished", 120_000),
      focus: { id: "restore-result", selector: "main", crop16x9: false, padding: 24 },
      holdSeconds: 3, resultProvenance: "live",
    },
  ],
  posterStep: "review",
}

/** @param {{ lab: LabCredentials }} context */
async function setup({ lab }) {
  const graph = labGraph(lab)
  const startedAt = new Date().toISOString()
  await removeLeftovers(graph)
  const created = await graph.request("POST", "/deviceManagement/deviceConfigurations", {
    "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", displayName: POLICY,
    description: "Device lock and Microsoft Defender settings for Windows devices.",
    passwordRequired: true, passwordMinimumLength: 12, passwordMinutesOfInactivityBeforeScreenTimeout: 15,
    defenderRequireRealTimeMonitoring: true, defenderRequireCloudProtection: true,
  })
  return { policyId: created.id, startedAt }
}

/** Deletes the walkthrough's policy and any copy, by exact name. @param {ReturnType<typeof labGraph>} graph @param {(line: string) => void} [log] */
async function removeLeftovers(graph, log = () => {}) {
  for (const name of [POLICY, COPY]) {
    const items = await graph.list(`/deviceManagement/deviceConfigurations?$filter=${encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`)}&$select=id,displayName`)
    for (const item of items) {
      await graph.request("DELETE", `/deviceManagement/deviceConfigurations/${item.id}`, undefined, { allow404: true })
      log("Deleted " + item.displayName)
    }
  }
}

/** @param {{ lab: LabCredentials, log: (line: string) => void }} context */
async function cleanup({ lab, log }) {
  await removeLeftovers(labGraph(lab), log)
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  await step("choose-backup", undefined, async () => {
    await observe()
    await delay(1500)
    await page.getByText(/\d+ items, /).first().hover()
    await delay(2000)
  })

  await step("choose-item", () => click(page.getByText(/\d+ items, /).first(), "Choose the latest backup"), async () => {
    await observe()
    await delay(1500)
    const search = page.getByPlaceholder("Search by name or type")
    await click(search, "Search the backup")
    await search.pressSequentially("Device lock", { delay: 70 })
    const item = page.getByRole("checkbox", { name: POLICY })
    await item.waitFor()
    await observe()
    await delay(1200)
    await click(item, "Select the policy")
    await observe()
    await delay(1500)
  })

  await step("choose-method", () => click(page.getByRole("button", { name: /^Next/ }), "Continue to the restore options"), async () => {
    await observe()
    await delay(1500)
    await page.getByText("Create copies", { exact: true }).hover()
    await delay(2500)
    await page.getByText(/^Replace in place/).first().hover()
    await delay(1500)
  })

  await step("review", () => click(page.getByRole("button", { name: /^Review/ }).last(), "Review the plan"), async () => {
    await observe()
    await delay(2000)
    await page.getByText(POLICY).first().hover()
    await delay(2000)
    await button("Restore 1 item").hover()
    await delay(1500)
  })

  await step("accept-first-change", () => click(button("Restore 1 item"), "Restore the item"), async () => {
    const dialog = page.locator('[role="dialog"]')
    await observe()
    await delay(2500)
    for (const box of await dialog.getByRole("checkbox").all()) {
      await click(box, "Confirm the disclaimer")
      await delay(500)
    }
    await observe()
    await delay(800)
    await click(dialog.getByRole("button", { name: "Accept and continue", exact: true }), "Accept and continue")
  })
  await waitBetweenSteps(page, () => page.getByRole("heading", { name: "Restore finished" }).isVisible(), 120_000, "the restore")

  await step("restore-finished", undefined, async () => {
    await page.getByText("Created a [Restored] copy").waitFor()
    await observe()
    await delay(1500)
    await page.getByText("Open in Intune").first().hover()
    await delay(2500)
  })
}

/** @param {LiveCaptureOptions} options */
export function capture({ outputDir, signal }) {
  return captureLiveDesktopScenario({
    spec: scenario, outputDir, signal, setup, cleanup, runSteps,
    prepare: async host => {
      await onboardLabTenant(host)
      await host.page.evaluate(() => { location.hash = "#/portal/backup?tab=restore" })
      await host.page.getByRole("heading", { name: "Choose a backup" }).waitFor({ timeout: 30_000 })
    },
  })
}
