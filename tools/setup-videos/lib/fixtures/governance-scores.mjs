import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */
/** @import { FixtureRequest } from "../electron-host.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ apiRoutes, readBody, accounts }) {
  const frameworkId = "nist-800-53"
  const frameworkName = "NIST SP 800-53"
  const assessedAt = "2026-12-09T08:30:00.000Z"
  const freshness = { assessedAt, ageDays: 0, stale: false }
  const formula = "Score divides matches by evaluated capabilities. Coverage divides evaluated capabilities by all in-scope capabilities."
  const identity = {
    runId: "demo-comparison-current", frameworkId, frameworkName, frameworkVersion: "Rev. 5",
    rulesetVersion: "1", rulesetSha256: "a".repeat(64), snapshotSha256: "b".repeat(64),
    profile: "Default", platforms: ["windows", "tenant"], assessedAt,
  }

  /** @param {number} matching @param {number} different @param {number} missing @param {number} unknown */
  function counted(matching, different, missing, unknown) {
    const evaluated = matching + different + missing
    const assessed = evaluated + unknown
    return {
      counts: { matching, different, missing, unknown, outsideScope: 0 },
      evaluated, assessed, score: Math.round(matching / evaluated * 1000) / 10,
      coverage: Math.round(evaluated / assessed * 1000) / 10, state: "scored", reason: null,
    }
  }

  const summaries = [
    counted(6, 1, 1, 2), counted(5, 1, 1, 3), counted(7, 1, 1, 1),
  ]
  const detailBase = {
    identity, freshness, unit: "capability", versionDetail: null,
    incompleteCollection: [], controls: [],
    unassessedNote: "Capabilities without enough evidence stay unknown.",
  }
  const earlier = [
    { runId: "demo-comparison-first", assessedAt: "2026-11-25T09:00:00.000Z", score: 50, coverage: 80, partial: false },
    { runId: "demo-comparison-second", assessedAt: "2026-12-02T09:00:00.000Z", score: 62.5, coverage: 80, partial: false },
  ]
  /** @param {typeof summaries[number]} score */
  function framework(score) {
    return {
      frameworkId, frameworkName, state: "scored", message: null, incompatible: [], historyOnly: [],
      latest: { ...detailBase, score, uncheckedReferences: 1, gapCount: 2, topGaps: [] },
      trend: [...earlier, { runId: identity.runId, assessedAt, score: score.score, coverage: score.coverage, partial: false }],
    }
  }

  /** @param {typeof summaries[number]} score */
  function detail(score) {
    const items = Object.entries(score.counts).flatMap(([result, count]) => {
      const topics = ["Screen lock", "Disk encryption", "Firewall", "Audit log", "Password history", "Device compliance", "Admin MFA"]
      return Array.from({ length: count }, (_, index) => ({
        kind: "capability", id: `demo-${result}-${index + 1}`,
        name: result === "matching" ? topics[index] : result === "different" ? "Idle timeout" : result === "missing" ? "Recovery controls" : `Unchecked capability ${index + 1}`,
        result, reason: result === "unknown" ? "Saved evidence cannot evaluate this capability." : "Based on the saved configuration comparison.",
        controlIds: [],
      }))
    })
    return { ...detailBase, score, items, gaps: [] }
  }

  /** @param {FixtureRequest} request */
  function selected(request) {
    const body = readBody(request)
    const index = accounts.findIndex(account => account.tenantId === body.tenantId)
    if (index < 0) throw new Error("Unknown demo governance tenant.")
    return { body, index }
  }

  apiRoutes["/api/scores"] = request => {
    const { body, index } = selected(request)
    const { tenantId, tenantName } = accounts[index]
    const score = summaries[index]
    if (body.action === "summary") {
      return { tenantId, tenantName, formula, staleAfterDays: 30, scoringChanged: false, frameworks: [framework(score)] }
    }
    if (body.action === "detail" && body.frameworkId === frameworkId && body.runId === undefined) {
      return { tenantId, tenantName, detail: detail(score) }
    }
    const targets = body.targetTenants
    if (body.action === "portfolio-summary" && index === 0 && Array.isArray(targets)
      && targets.length === 2 && accounts.slice(1).every(account => targets.some(target => target?.tenantId === account.tenantId))) {
      return {
        formula, tenants: accounts.map((account, row) => ({
          tenantId: account.tenantId, tenantName: account.tenantName, error: null,
          frameworks: [{
            frameworkId, frameworkName, state: "scored", message: null,
            score: summaries[row].score, coverage: summaries[row].coverage,
            unknown: summaries[row].counts.unknown, gapCount: 2, ...freshness, partial: false,
            version: identity.frameworkVersion,
          }],
        })),
      }
    }
    throw new Error("Unexpected demo scores action.")
  }

  const coreFrameworks = apiRoutes["/api/frameworks"]
  apiRoutes["/api/frameworks"] = request => {
    const body = readBody(request)
    if (body.action !== "workspace-load") return coreFrameworks(request)
    selected(request)
    if (body.frameworkId !== "cis-benchmarks") throw new Error("Unexpected demo workspace.")
    return { history: [] }
  }

  // Overview independently reads all three evidence sources, including when there are
  // no recorded deviations or adoptions. Keep the evidence pack control available.
  apiRoutes["/api/hygiene"] = request => {
    if (selected(request).body.action !== "list") throw new Error("The overview only reads saved hygiene.")
    return { rules: [], findings: [], total: 0, scans: [{
      id: "demo-governance-scan", backupId: "demo-december-backup", collectedAt: assessedAt,
      counts: { definite: 0, possible: 0 }, completeness: "complete",
    }] }
  }
  apiRoutes["/api/standards"] = request => {
    const { body } = selected(request)
    if (body.action === "list-customizations") return { customizations: [] }
    if (body.action === "list-adoptions") return { adoptions: [] }
    throw new Error("The overview only reads saved standards and customizations.")
  }
}

export function loadGovernanceScoresFixture() {
  return loadBatch4Fixture("/portal/governance/overview", customize, { portfolio: true })
}
