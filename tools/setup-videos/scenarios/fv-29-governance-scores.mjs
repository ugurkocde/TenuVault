import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { loadGovernanceFixture } from "../lib/fixtures/governance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

export const loadFixture = () => loadGovernanceFixture("/portal/governance/overview")

const tiles = 'main div.grid:has(> * :text-is("Latest baseline score"))'
const attention = 'section[aria-label="Needs attention"]'
const cards = 'main div.grid:has(> section[aria-label="NIST CSF 2.0 score"])'
const nist = 'section[aria-label="NIST CSF 2.0 score"]'
const detail = 'section[aria-label="How this score is counted"]'
const portfolio = 'section[aria-label="Portfolio scores"]'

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
  id: "FV-29",
  slug: "fv-29-governance-scores",
  title: "Review governance posture and baseline scores",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/features/governance/OverviewTab.tsx",
    "src/renderer/features/scores/ScoresTab.tsx",
    "src/renderer/features/scores/FrameworkCard.tsx",
    "src/renderer/features/scores/ScoreDetail.tsx",
    "src/renderer/features/scores/PortfolioScores.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review governance posture",
    subtitleLines: ["Read the overview, check baseline scores, and compare customer tenants."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Read every score with its coverage",
    subtitleLines: ["Check the assessed date and the counted gaps before you act on a score."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-overview", chapter: "Governance overview",
      caption: "In Governance, the overview shows the latest score, open findings, accepted deviations and standards, each with its source.",
      action: "Read the four overview tiles and their evidence dates.",
      ready: ready(`${tiles}:has-text("81% on 87.5% coverage")`), focus: focus("governance-overview-tiles", tiles),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "review-attention", chapter: "Needs attention",
      caption: "Needs attention lists what to work on first. Export evidence pack saves these figures in one file.",
      action: "Read the attention list and find the evidence pack export.",
      ready: ready(`${attention}:has-text("expired")`), focus: focus("governance-needs-attention", attention),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-framework-scores", chapter: "Baseline scores",
      caption: "Baseline scores show each framework’s score with its coverage, unknown count, trend and top gaps.",
      action: "Open Baseline scores and read the NIST CSF 2.0 and ISO 27001 cards.",
      ready: ready(`${nist}:has-text("Top actionable gaps")`), focus: focus("framework-score-cards", cards, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "trace-score", chapter: "How a score is counted",
      caption: "How this score is counted lists every capability by result, with the evidence and priority behind each gap.",
      action: "Open the NIST CSF 2.0 breakdown and expand the BitLocker evidence.",
      ready: ready(`${detail}:has-text("NIST CSF 2.0: how the score is counted")`), focus: focus("score-breakdown", detail, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "compare-portfolio", chapter: "Portfolio (MSP)",
      caption: "On MSP, Load portfolio lists each customer’s own scores, coverage and assessed dates.",
      action: "Load the portfolio and spot the stale and partial rows.",
      ready: ready(`${portfolio}:has(button:text-is("Load portfolio"))`), focus: focus("portfolio-scores", portfolio, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "open-customer-breakdown", chapter: "Customer breakdown",
      caption: "Details opens the same breakdown for that customer tenant, from its own saved comparison.",
      action: "Open the Fabrikam NIST CSF 2.0 breakdown.",
      ready: ready(`${detail}:has-text("Fabrikam, assessed")`), focus: focus("customer-score-breakdown", detail, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-framework-scores",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const tileGrid = page.locator(tiles)
  const attentionList = page.locator(attention)
  const nistCard = page.locator(nist)
  const isoCard = page.locator('section[aria-label="ISO/IEC 27001:2022 score"]')
  const breakdown = page.locator(detail)
  const portfolioCard = page.locator(portfolio)

  await step("read-overview", undefined, async () => {
    await page.getByRole("heading", { name: "Governance", exact: true }).first().waitFor()
    await observe()
    await delay(2600)
    await smoothScrollTo(page, tileGrid.getByText("3 definite, 2 possible", { exact: false }))
    await observe()
    await delay(2600)
    await smoothScrollTo(page, tileGrid.getByText("2 expired", { exact: true }))
    await observe()
    await delay(2600)
    await smoothScrollTo(page, tileGrid.getByText("2 deviations", { exact: true }))
    await observe()
    await delay(2600)
  })

  await step("review-attention", () => smoothScrollTo(page, attentionList), async () => {
    await observe()
    await delay(3000)
    await smoothScrollTo(page, attentionList.getByText(/policy contains deprecated settings/))
    await observe()
    await delay(2600)
    await smoothScrollTo(page, page.getByRole("button", { name: "Export evidence pack", exact: true }))
    await observe()
    await delay(2800)
  })

  await step("read-framework-scores", async () => {
    await click(page.getByRole("link", { name: "Open baseline scores", exact: true }).first(), "Open the baseline scores")
  }, async () => {
    await smoothScrollTo(page, nistCard.getByText("Technical score", { exact: true }))
    await observe()
    await delay(3000)
    await smoothScrollTo(page, nistCard.getByText("Top actionable gaps", { exact: true }))
    await observe()
    await delay(3000)
    await smoothScrollTo(page, isoCard.getByText("Stale", { exact: true }))
    await observe()
    await delay(2800)
  })

  await step("trace-score", async () => {
    await click(nistCard.getByRole("button", { name: "How this score is counted" }), "Open the NIST CSF 2.0 breakdown")
    await smoothScrollTo(page, breakdown)
  }, async () => {
    await observe()
    await delay(2800)
    const bitlocker = breakdown.locator("li").filter({ hasText: "BitLocker encryption for operating system drives" }).first()
    await click(bitlocker.getByText(/^Evidence and priority/), "Show the BitLocker evidence and priority")
    await bitlocker.getByText(/observed Disabled, expected Enabled/).waitFor()
    await smoothScrollTo(page, bitlocker.getByText(/observed Disabled, expected Enabled/))
    await observe()
    await delay(3400)
    await smoothScrollTo(page, breakdown.getByText(/^Source controls/))
    await observe()
    await delay(2600)
  })
  await click(breakdown.getByRole("button", { name: "Close", exact: true }), "Close the breakdown")
  await breakdown.waitFor({ state: "hidden" })

  await step("compare-portfolio", () => smoothScrollTo(page, portfolioCard), async () => {
    await click(portfolioCard.getByRole("button", { name: "Load portfolio", exact: true }), "Load the customer portfolio")
    await portfolioCard.getByRole("cell", { name: "Northwind Traders" }).first().waitFor()
    await smoothScrollTo(page, portfolioCard.locator("table"))
    await observe()
    await delay(3400)
    await smoothScrollTo(page, portfolioCard.getByText("Partial", { exact: true }))
    await observe()
    await delay(2600)
  })

  await step("open-customer-breakdown", async () => {
    await click(portfolioCard.getByRole("button", { name: "Score details for Fabrikam, NIST CSF 2.0", exact: true }), "Open the Fabrikam breakdown")
    await breakdown.getByText(/^Fabrikam, assessed/).waitFor()
    await smoothScrollTo(page, breakdown)
  }, async () => {
    await observe()
    await delay(3000)
    await smoothScrollTo(page, breakdown.getByText(/^Unknown \(/))
    await observe()
    await delay(2800)
  })
}
