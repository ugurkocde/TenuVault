import { desktopTenantMask, flagshipCut, graphRead, labTenant, liveStep, stopOnUncertainRecovery } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-19",
  slug: "fv-19-cis-benchmarks-remediation",
  title: "Assess and remediate CIS findings",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/FrameworksPage.tsx",
    "src/renderer/components/CisBenchmarksNavigation.tsx",
    "src/renderer/features/cis-remediation/CisRemediationPanel.tsx",
    "src/renderer/features/cis-preview/CisBenchmarksPreview.tsx",
  ],
  liveTenants: labTenant,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
      graphRead("/deviceManagement/deviceCompliancePolicies"),
    ],
    proposedWrites: [
      "Record a synthetic lab assessment exclusion and name the remediation run with TVDEMO-FV19-<runId>.",
      "Create only the reviewed unassigned Settings Catalog remediation policy for the selected finding. Use the same prefix for the policy name.",
    ],
    rollbackPlan: [
      "Restore the prior assessment exclusion state only for the exact journaled lab assessment and exclusion IDs.",
      "Reverse the deployment only for the owned Settings Catalog policy at the exact ID returned to this run.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove only journaled run-owned remediation policies or assessment exclusions by exact ID after ownership read-back.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Verify lab pack delivery before capture. Read the resulting Settings Catalog policy and assignments by exact ID and compare them with the reviewed remediation.",
      "Rerun the assessment, check its trend and evidence against the same finding, and confirm the owned policy is absent by exact ID after cleanup.",
    ],
  },
  intro: {
    eyebrow: "CIS Benchmarks", title: "Review and remediate findings",
    subtitleLines: ["Assess the lab tenant, review exclusions, and verify one approved change."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "CIS Benchmarks", title: "Review the updated assessment",
    subtitleLines: ["Use the trend and evidence export to review what changed."],
    durationSeconds: 4,
  },
  mandatoryMasks: [desktopTenantMask],
  steps: [
    liveStep("assess-benchmark", "Review the assessment and pass rate.",
      "After validating live pack delivery in the lab, open a Level 1 or Level 2 assessment and frame only the summary metrics.",
      { text: "CIS Benchmarks", timeoutMs: 30000 }, 'main'),
    liveStep("review-finding", "Record an exclusion and review the proposed remediation.",
      "Use a synthetic reason after approval. Review one selected finding and show the app change preview without quoting benchmark text in captions.",
      { selector: '#cis-deploy-title', timeoutMs: 30000 }, '[aria-labelledby="cis-deploy-title"]'),
    liveStep("verify-remediation", "Read back the change and reassess the tenant.",
      "After approving the deployment, compare the policy read-back with the preview. Review the assessment trend and export masked evidence.",
      { selector: '#cis-remediation-history-title', timeoutMs: 60000 },
      '[aria-labelledby="cis-remediation-history-title"]'),
  ],
  posterStep: "review-finding",
  verticalCut: flagshipCut(["review-finding", "verify-remediation"]),
}
