import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ apiRoutes, readBody, accounts: [account] }) {
  const collectedAt = "2026-12-08T09:00:00.000Z"
  const backupId = "demo-hygiene-backup"
  const hash = "c".repeat(64)
  const folder = "ConfigurationPolicies"

  /** @param {string} id @param {string} name */
  const policy = (id, name) => ({ folder, id, name })
  const kiosk = policy("demo-kiosk-profile", "Windows kiosk profile")
  const workstations = policy("demo-workstation-profile", "Windows workstation profile")

  const rules = [
    { id: "deprecated-setting", name: "Deprecated setting", description: "Identifies definitions marked deprecated in the Settings Catalog.", limits: "Only checks catalog definitions that were read." },
    { id: "conflicting-setting", name: "Conflicting settings", description: "Finds different values for a setting that may reach the same devices.", limits: "Does not infer group membership or filter overlap." },
    { id: "duplicate-profile", name: "Duplicate profiles", description: "Identifies policies with the same configuration.", limits: "Review their assignment intent before consolidating." },
    { id: "unassigned-policy", name: "Unassigned policy", description: "Finds collected policies with no assignments.", limits: "An unassigned policy can be intentionally staged." },
    { id: "broken-reference", name: "Broken reference", description: "Finds references to objects confirmed missing.", limits: "An unreadable group stays unknown." },
  ]
  const evidence = {
    status: "open", severity: "medium", details: {}, evidenceSha256: hash,
    backupId, collectedAt, firstSeenAt: collectedAt, lastSeenAt: collectedAt, review: null,
  }
  const findings = [
    {
      ...evidence, id: "demo-deprecated", ruleId: rules[0].id, classification: "definite",
      title: "Deprecated legacy browser setting", summary: "One definition is deprecated.",
      explanation: "The collected policy includes a setting the catalog has marked deprecated.",
      policies: [kiosk],
      settings: [{ definitionId: "demo_legacy_browser_mode", values: [{ policyId: kiosk.id, display: "Enabled", valueSha256: hash }] }],
    },
    {
      ...evidence, id: "demo-overlap", ruleId: rules[1].id, classification: "possible",
      title: "Possible idle timeout conflict", summary: "Two policies set different values.",
      explanation: "The workstation and kiosk profiles set different timeouts. Review their effective targeting.",
      policies: [workstations, kiosk],
      settings: [{ definitionId: "demo_idle_timeout_minutes", values: [
        { policyId: workstations.id, display: "10 minutes", valueSha256: "d".repeat(64) },
        { policyId: kiosk.id, display: "30 minutes", valueSha256: "e".repeat(64) },
      ] }],
    },
    {
      ...evidence, id: "demo-duplicate", ruleId: rules[2].id, classification: "possible",
      title: "Duplicate workstation profiles", summary: "Settings match, but assignments differ.",
      explanation: "Compare targeting before deciding whether the duplicate is intentional.",
      policies: [workstations, policy("demo-workstation-pilot", "Workstation pilot")], settings: [],
    },
    {
      ...evidence, id: "demo-unassigned", ruleId: rules[3].id, classification: "definite",
      title: "Pilot profile has no assignments", summary: "No assignment was collected for the policy.",
      explanation: "The staged encryption profile has no assignments in this backup.",
      policies: [policy("demo-encryption-pilot", "Encryption pilot")], settings: [],
    },
    {
      ...evidence, id: "demo-reference", ruleId: rules[4].id, classification: "definite",
      title: "Missing pilot assignment group", summary: "A collected reference could not be resolved.",
      explanation: "The pilot policy refers to a group that was confirmed missing during the sample scan.",
      policies: [policy("demo-device-pilot", "Device restrictions pilot")], settings: [],
    },
  ]
  const scan = {
    id: "demo-hygiene-scan", createdAt: "2026-12-09T09:00:00.000Z", backupId, collectedAt,
    completeness: "complete", partialReason: null, covered: [folder], notCollected: [],
    itemCount: 14, unreadableItems: 0, unknowns: [], groupResolution: { state: "resolved", reason: null },
    catalog: { state: "checked", checkedAt: "2026-12-09T09:00:00.000Z", total: 1280, reason: null },
    counts: { definite: 3, possible: 2 },
  }
  apiRoutes["/api/hygiene"] = request => {
    const body = readBody(request)
    if (body.tenantId !== account.tenantId) throw new Error("Unknown demo hygiene tenant.")
    if (body.action === "list") return { rules, scans: [scan], findings, total: findings.length }
    if (body.action === "get") {
      const finding = findings.find(item => item.id === body.findingId)
      if (finding) return { finding, rule: rules.find(rule => rule.id === finding.ruleId), scan }
    }
    throw new Error("Unexpected demo hygiene action.")
  }
}

export function loadPolicyHygieneFixture() {
  return loadBatch4Fixture("/portal/governance/hygiene", customize)
}
