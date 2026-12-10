import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadTenantDashboardFixture as loadFixture } from "../lib/fixtures/tenant-dashboard.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const firstBackup = 'section:has(> div h2:text-is("Your first backup is done"))'
const lastBackup = 'section[aria-label="Last backup"]'
const policies = 'section[aria-label="Policies protected"]'
const baseline = 'section[aria-label="Baseline score"]'

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true, forbidSelectors: ["main .animate-pulse"] }
}

/** @param {string} id @param {string} selector @returns {FocusAnchor} */
function focus(id, selector) {
  return { id, selector, crop16x9: false, crop9x16: true, highlight: false, padding: 28 }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-03",
  slug: "fv-03-tenant-dashboard",
  title: "Tenant Dashboard & First-Backup Next Steps",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "tenant-dashboard",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["read-backup-health", "read-baseline-score", "find-next-steps"],
  },
  sourceAnchors: [
    "src/portal/app/portal/dashboard/page.tsx",
    "src/portal/components/dashboard/first-backup-hero.tsx",
    "src/portal/components/dashboard/tiles.tsx",
    "src/portal/app/portal/backup/page.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated dashboard metrics",
    transcriptLine: "Silent walkthrough. The tenant, backup metrics, and baseline score shown use simulated demo data on Pro.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Read your tenant dashboard",
    subtitleLines: ["Review backup health, what was protected, and what to do next."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "After your first backup",
    subtitleLines: ["Review the saved contents, then set up automatic backups."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-backup-health", chapter: "Backup health",
      caption: "Last backup shows when the run finished. Tenant Health reflects the newest successful backup.",
      action: "Inspect the Completed and Healthy indicators and the saved policy count.",
      ready: ready(`${lastBackup}:has-text("Tenant Health: Healthy")`), focus: focus("last-backup", lastBackup),
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "read-policy-breakdown", chapter: "Policies protected",
      caption: "Policies protected counts items in the latest complete backup and breaks them down by policy type.",
      action: "Read the total and the Settings catalog and Conditional Access rows.",
      ready: ready(`${policies}:has-text("In the latest complete backup")`), focus: focus("policies-protected", policies),
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "read-baseline-score", chapter: "Baseline score",
      caption: "On Pro, read the saved baseline score alongside its assessed date, coverage, and unknown count.",
      action: "Review the score and the evidence coverage for NIST CSF 2.0.",
      ready: ready(`${baseline}:has-text("On 80% coverage, 4 unknown.")`), focus: focus("baseline-score", baseline),
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "find-next-steps", chapter: "First-backup next steps",
      caption: "The first-backup banner links to your saved backup and to the schedule for future runs.",
      action: "Return to the first-backup banner and locate both next steps.",
      ready: ready(firstBackup), focus: focus("first-backup-banner", firstBackup),
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "open-saved-backup", chapter: "Inspect the first backup",
      caption: "View backup opens the saved run in Backup History. Review its coverage and contents there.",
      action: "Follow View backup to the saved run and read Backup Details.",
      ready: ready('div:has(> div > div > h2:text-is("Backup Details")) [aria-label="Backup coverage"]'),
      focus: { id: "first-backup-details", selector: 'div:has(> div > div > h2:text-is("Backup Details"))', highlight: false },
      masks: [{
        id: "backup-page-tenant-identity", selector: '[aria-label="Select tenant"] > span:first-of-type',
        required: false, padding: 3, reason: "Cover the tenant name if the Backup page picker is in view.",
      }],
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-backup-health",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const banner = page.locator(firstBackup)
  const health = page.locator(lastBackup)
  const policyTile = page.locator(policies)
  const score = page.locator(baseline)
  const viewBackup = banner.getByRole("link", { name: "View backup", exact: true })

  await step("read-backup-health", undefined, async () => {
    await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor()
    await smoothScrollTo(page, health.getByText("Completed", { exact: true }))
    await observe()
    await delay(3900)
    await smoothScrollTo(page, health.getByText(/44 policies/))
    await observe()
    await delay(4000)
  })

  await step("read-policy-breakdown", () => smoothScrollTo(page, policyTile), async () => {
    await policyTile.getByText("44", { exact: true }).waitFor()
    await smoothScrollTo(page, policyTile.getByText("Settings catalog", { exact: true }))
    await observe()
    await delay(3900)
    await smoothScrollTo(page, policyTile.getByText("Conditional Access", { exact: true }))
    await observe()
    await delay(4000)
  })

  await step("read-baseline-score", () => smoothScrollTo(page, score), async () => {
    await smoothScrollTo(page, score.getByText("75%", { exact: true }))
    await observe()
    await delay(3900)
    await smoothScrollTo(page, score.getByText(/On 80% coverage, 4 unknown\. Assessed/))
    await observe()
    await delay(4000)
  })

  await step("find-next-steps", () => smoothScrollTo(page, banner), async () => {
    await smoothScrollTo(page, banner.getByRole("link", { name: "Turn on daily backups", exact: true }))
    await observe()
    await delay(3900)
    await smoothScrollTo(page, viewBackup)
    await observe()
    await delay(4000)
  })

  await step("open-saved-backup", () => click(viewBackup, "Open the first saved backup"), async () => {
    await smoothScrollTo(page, page.getByRole("heading", { name: "Backup Details", exact: true }))
    await observe()
    await delay(3900)
    await smoothScrollTo(page, page.locator('[aria-label="Backup coverage"]'))
    await observe()
    await delay(4000)
  })
}
