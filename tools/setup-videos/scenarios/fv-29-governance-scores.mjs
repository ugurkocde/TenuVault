import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadGovernanceScoresFixture as loadFixture } from "../lib/fixtures/governance-scores.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const posture = "main p:text-matches(\"NIST SP 800-53, assessed\")"
const evidence = "section[aria-label=\"Where governance fits\"] button:text-is(\"Export evidence pack\"):enabled"
const freshness = "section[aria-label=\"How scores work\"]"
const framework = "section[aria-label=\"NIST SP 800-53 score\"]"
const portfolio = "section[aria-label=\"Portfolio scores\"] tbody"
const detail = "section[aria-label=\"How this score is counted\"]"
const customer = "section[aria-label=\"How this score is counted\"] p:text-matches(\"^Fabrikam Inc, assessed\")"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-29",
  slug: "fv-29-governance-scores",
  title: "Review governance posture and baseline scores",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance-scores",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/governance/OverviewTab.tsx",
    "src/renderer/features/governance/FreshnessStrip.tsx",
    "src/renderer/features/scores/ScoresTab.tsx",
    "src/renderer/features/scores/FrameworkCard.tsx",
    "src/renderer/features/scores/ScoreDetail.tsx",
    "src/renderer/features/scores/PortfolioScores.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated posture",
    transcriptLine: "The posture evidence, score trends, coverage, and MSP customer rows are simulated. No evidence pack was exported and nothing was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review governance posture and baseline scores",
    subtitleLines: ["Check evidence freshness, understand score coverage, and drill into a customer tenant."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Read the evidence behind the score",
    subtitleLines: ["Use the dates and coverage to decide which comparison needs a fresh review."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "read-posture", chapter: "Posture at a glance",
      caption: "Governance Overview shows the latest saved baseline score, hygiene scan, accepted deviations, and standard adoption status.",
      action: "Show the latest dated score in the posture tiles.",
      ready: ready(posture),
      focus: { id: "read-posture-focus", selector: posture, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-evidence-pack", chapter: "Evidence pack",
      caption: "Export evidence pack collects these saved sources in one JSON file. The control becomes available after all four reads succeed.",
      action: "Show the enabled evidence pack control.",
      ready: ready(evidence),
      focus: { id: "find-evidence-pack-focus", selector: evidence, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "check-freshness", chapter: "Source and freshness",
      caption: "Baseline Scores dates the comparison evidence. Review its age before using the score to make a decision.",
      action: "Open Baseline scores and wait for saved comparison evidence.",
      ready: ready(framework),
      focus: { id: "check-freshness-focus", selector: freshness, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-score-and-trend", chapter: "Coverage and trend",
      caption: "Six of eight evaluated capabilities match. Eight of ten in-scope capabilities could be assessed. The trend connects comparable runs.",
      action: "Show the score card with the counted denominator and trend.",
      ready: ready(framework),
      focus: { id: "read-score-and-trend-focus", selector: framework, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-customers", chapter: "MSP portfolio",
      caption: "Load the portfolio to compare each customer’s score, coverage, and assessment date from its own saved comparison.",
      action: "Load the three fictional customer rows.",
      ready: ready(portfolio),
      focus: { id: "compare-customers-focus", selector: portfolio, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "drill-into-customer", chapter: "Customer evidence",
      caption: "Open Fabrikam’s score details to see which capabilities matched, differed, were missing, or could not be evaluated.",
      action: "Open Fabrikam’s score detail without changing the selected tenant.",
      ready: ready(customer),
      focus: { id: "drill-into-customer-focus", selector: detail, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-score-and-trend",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("read-posture", undefined, () => holdView(page, posture))
  await step("find-evidence-pack", undefined, () => holdView(page, evidence))
  await step("check-freshness", async () => {
    await click(page.getByRole("link", { name: "Baseline scores", exact: true }), "Open Baseline scores")
  }, () => holdView(page, freshness))
  await step("read-score-and-trend", undefined, () => holdView(page, framework))
  await step("compare-customers", async () => {
    await click(page.getByRole("button", { name: "Load portfolio", exact: true }), "Open Load portfolio")
  }, () => holdView(page, portfolio))
  await step("drill-into-customer", async () => {
    await click(page.getByRole("button", { name: "Score details for Fabrikam Inc, NIST SP 800-53", exact: true }), "Open Score details for Fabrikam Inc, NIST SP 800-53")
  }, () => holdView(page, detail))
}
