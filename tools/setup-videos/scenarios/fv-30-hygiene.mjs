import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { loadGovernanceFixture } from "../lib/fixtures/governance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

export const loadFixture = () => loadGovernanceFixture("/portal/governance/hygiene")

const scanCard = 'section[aria-label="Latest hygiene scan"]'
const findingsCard = 'section[aria-label="Hygiene findings"]'
const fleetCard = 'section[aria-label="Fleet hygiene summary"]'
const expandedFinding = `${findingsCard} li:has(button[aria-expanded="true"])`

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true, forbidSelectors: ["main .animate-pulse"] }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 28) {
  return { id, selector, crop16x9: false, crop9x16: false, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-30",
  slug: "fv-30-hygiene",
  title: "Find policy conflicts and hygiene problems",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/features/hygiene/HygieneTab.tsx",
    "src/renderer/features/hygiene/ScanSummary.tsx",
    "src/renderer/features/hygiene/FindingDetail.tsx",
    "src/renderer/features/hygiene/FleetSummary.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Find policy conflicts and hygiene problems",
    subtitleLines: ["Scan the latest backup, read each finding, and record your review."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review findings without touching a policy",
    subtitleLines: ["Scans read a backup. Reviews are recorded in the Audit Log."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "run-scan", chapter: "Run a scan",
      caption: "In Conflicts and hygiene, select Scan latest backup. The scan reads the latest complete backup and never changes the tenant.",
      action: "Start a scan of the latest complete backup.",
      ready: ready(`${scanCard}:has(button:text-is("Scan latest backup"))`), focus: focus("hygiene-scan", scanCard),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-scan", chapter: "Read a scan",
      caption: "The scan names its source backup, the objects inspected, definite and possible findings, and when the Settings Catalog was checked.",
      action: "Read the scan facts and coverage chips.",
      ready: ready(`${scanCard}:has-text("3 definite, 2 possible")`), focus: focus("hygiene-scan-summary", scanCard),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "filter-findings", chapter: "Filter findings",
      caption: "Filter by status, classification, rule or name. Export CSV or Export JSON saves the findings shown.",
      action: "Show definite findings, then only deprecated settings.",
      ready: ready(findingsCard), focus: focus("hygiene-findings", findingsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-deprecated", chapter: "Deprecated settings",
      caption: "A deprecated setting names the setting, every policy that sets it, and when the Settings Catalog was checked.",
      action: "Open the Defender deprecated setting finding.",
      ready: ready(`${expandedFinding}:has-text("Settings Catalog checked")`), focus: focus("deprecated-finding", findingsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-conflict", chapter: "Conflicting settings",
      caption: "A conflict shows the rule and its limits, the evidence backup, and the value each policy sets.",
      action: "Open the BitLocker encryption method conflict.",
      ready: ready(`${expandedFinding}:has-text("XTS-AES 128-bit")`), focus: focus("conflict-finding", findingsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "acknowledge-finding", chapter: "Review a finding",
      caption: "Write a note and select Acknowledge. Mark as false positive needs a reason. A review never changes a policy.",
      action: "Acknowledge the duplicate Wi-Fi profile finding with a note.",
      ready: ready(`${expandedFinding}:has-text("Two Wi-Fi profiles have identical settings")`), focus: focus("acknowledged-finding", findingsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "fleet-summary", chapter: "Fleet summary (MSP)",
      caption: "On MSP, Load fleet summary shows each customer’s latest collection, open findings and top of the queue.",
      action: "Load the fleet summary for the customer tenants.",
      ready: ready(`${fleetCard}:has(td:text-is("Northwind Traders"))`), focus: focus("hygiene-fleet", fleetCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-conflict",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const scan = page.locator(scanCard)
  const list = page.locator(findingsCard)
  const fleet = page.locator(fleetCard)
  /** @param {string} title */
  const finding = title => list.locator("li").filter({ hasText: title }).first()

  await step("run-scan", undefined, async () => {
    await page.getByRole("heading", { name: "Governance", exact: true }).first().waitFor()
    await observe()
    await delay(2600)
    await click(scan.getByRole("button", { name: "Scan latest backup", exact: true }), "Scan the latest backup")
    await scan.getByRole("button", { name: "Scan latest backup", exact: true }).waitFor()
    await observe()
    await delay(2400)
    // The finished scan stays in the activity panel; dismiss it so it does not cover the findings.
    await click(page.getByRole("button", { name: "Dismiss Hygiene scan", exact: true }), "Dismiss the finished scan")
    await page.locator('section[aria-label="Background activity"]').waitFor({ state: "hidden" })
  })

  await step("read-scan", undefined, async () => {
    await smoothScrollTo(page, scan.getByText("Source backup", { exact: true }))
    await observe()
    await delay(2800)
    await smoothScrollTo(page, scan.getByText(/^Settings Catalog: checked/))
    await observe()
    await delay(2800)
  })

  await step("filter-findings", () => smoothScrollTo(page, list), async () => {
    await observe()
    await delay(2400)
    await list.getByLabel("Classification").selectOption("definite")
    await list.getByText("3 of 7 findings shown.").waitFor()
    await observe()
    await delay(2600)
    await list.getByLabel("Classification").selectOption("all")
    await list.getByLabel("Rule").selectOption({ label: "Deprecated settings" })
    await list.getByText("1 of 7 findings shown.").waitFor()
    await smoothScrollTo(page, list.getByRole("button", { name: "Export CSV" }))
    await observe()
    await delay(2600)
  })

  await step("read-deprecated", async () => {
    await click(finding("Deprecated setting in WIN - Defender Baseline").getByRole("button").first(), "Open the deprecated setting finding")
    await page.locator(expandedFinding).getByText(/Settings Catalog checked/).waitFor()
  }, async () => {
    await observe()
    await delay(2600)
    await smoothScrollTo(page, page.locator(expandedFinding).getByText("device_vendor_msft_policy_config_defender_allowintrusionpreventionsystem"))
    await observe()
    await delay(2800)
  })

  await step("read-conflict", async () => {
    await list.getByLabel("Rule").selectOption("all")
    await list.getByText("6 of 7 findings shown.").waitFor()
    await smoothScrollTo(page, finding("BitLocker encryption method differs"))
    await click(finding("BitLocker encryption method differs").getByRole("button").first(), "Open the BitLocker conflict")
    await page.locator(expandedFinding).getByText("XTS-AES 128-bit").waitFor()
  }, async () => {
    const open = page.locator(expandedFinding)
    await smoothScrollTo(page, open.getByText(/^Rule conflicting-setting/))
    await observe()
    await delay(2800)
    await smoothScrollTo(page, open.getByText("XTS-AES 128-bit"))
    await observe()
    await delay(3000)
  })

  await step("acknowledge-finding", async () => {
    const wifi = finding("Two Wi-Fi profiles have identical settings")
    await smoothScrollTo(page, wifi)
    await click(wifi.getByRole("button").first(), "Open the duplicate Wi-Fi finding")
    await wifi.getByLabel("Note or false positive reason").waitFor()
  }, async () => {
    const wifi = finding("Two Wi-Fi profiles have identical settings")
    const note = wifi.getByLabel("Note or false positive reason")
    await smoothScrollTo(page, note)
    await observe()
    await click(note, "Write a review note")
    await note.pressSequentially("Copy is kept for the guest network rollout.", { delay: 35 })
    await delay(1200)
    await click(wifi.getByRole("button", { name: "Acknowledge", exact: true }), "Acknowledge the finding")
    await wifi.getByText(/^Acknowledged by Contoso Admin/).waitFor()
    await smoothScrollTo(page, wifi.getByText(/^Acknowledged by Contoso Admin/))
    await observe()
    await delay(3000)
  })

  await step("fleet-summary", async () => {
    await smoothScrollTo(page, fleet)
    await click(fleet.getByRole("button", { name: "Load fleet summary", exact: true }), "Load the fleet summary")
    await fleet.getByRole("cell", { name: "Northwind Traders" }).waitFor()
  }, async () => {
    await smoothScrollTo(page, fleet.locator("table"))
    await observe()
    await delay(3200)
  })
}
