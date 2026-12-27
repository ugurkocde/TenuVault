import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import type { Tenant } from "~/contexts/TenantContext"
import { featureCall } from "../../lib/feature-api"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { toast } from "../../lib/toast"
import type { Assessment, BaselinePolicy } from "../../../shared/frameworks/policies"
import { knownBenchmarkName, packBenchmarkName, selectedDeviatingFindings } from "../../../shared/frameworks/cis-display"
import { cachedCisCatalog } from "../../lib/cis-catalog-cache"
import { deploymentReferenceLabel, remediationTitle } from "./CisRemediationHistory"
import { PATH, type Deployment } from "./api"


const button = "inline-flex h-10 items-center justify-center gap-2 rounded-full border border-gray-200 bg-white px-5 text-sm font-medium text-gray-800 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"

/**
 * Deploy and remediation from a benchmark assessment. Planning happens in the
 * main process through the change-set engine; this panel only selects findings
 * or whole policies. The planned deployment opens in the remediation history,
 * which hosts the shared review, apply and rollback flow for every deployment.
 */
/** `readOnly` marks saved results, whose findings cannot be selected until the assessment runs again. */
export function CisRemediationPanel({ tenant, assessment, policies, reference, selectedKeys, onPlanned, readOnly = false }: { tenant: Tenant | undefined; assessment: Assessment; policies: BaselinePolicy[]; reference: string; selectedKeys: Set<string>; onPlanned: (deploymentId: string) => void; readOnly?: boolean }) {
  const ui = useUiText()
  const [busy, setBusy] = useState(false)
  const deviating = selectedDeviatingFindings(assessment.findings, selectedKeys)
  const plan = async () => {
    if (!tenant || readOnly) return
    setBusy(true)
    const benchmarkId = reference.trim().split(/\s+/)[0] ?? ""
    const benchmarkName = (packBenchmarkName(policies)?.trim() || knownBenchmarkName(benchmarkId) || cachedCisCatalog(tenant.credentials?.tenantId)?.find(benchmark => benchmark.id === benchmarkId)?.name) ?? null
    try {
      const result = await featureCall<{ deployment: Deployment }>(PATH, tenant, "plan", {
        title: remediationTitle(true, deploymentReferenceLabel(reference, tenant.credentials?.tenantId, benchmarkName)),
        reference, ...(benchmarkName ? { benchmarkName } : {}), runId: assessment.runId, policies: JSON.parse(JSON.stringify(policies)) as unknown[],
        findings: assessment.findings,
        selectedPolicyIndexes: [...indexes],
      })
      onPlanned(result.deployment.id)
      toast(ui("cisRemediation.benchmarkDeploymentPlannedReviewIt"), "success")
    } catch (error) { showFeaturePlanError(error); toast(error instanceof Error ? uiKnown(error.message) : ui("cisRemediation.planningFailed"), "error") } finally { setBusy(false) }
  }
  const indexes = new Set(deviating.map(finding => finding.policyIndex))
  const extra = assessment.findings.filter(finding => indexes.has(finding.policyIndex) && !selectedKeys.has(finding.key))
  return <details className="mt-4 border-t pt-4 text-sm">
    <summary className="cursor-pointer font-medium">{ui("cisRemediation.deployWholeBenchmarkPolicies")}</summary>
    <p className="my-3">{ui("cisRemediation.missingFindingsAndWholeBenchmark")}</p>
    <p>{ui("frameworks.hubExtra")} · {extra.length}</p>
    <ul className="my-3 max-h-60 overflow-auto">{extra.map(f => <li className="break-all" key={f.key}>{f.policyName} · {f.settingId}</li>)}</ul>
    <button type="button" className={button} disabled={busy || readOnly || !deviating.length || !tenant} onClick={() => void plan()}>{ui("cisRemediation.deployWholeBenchmarkPolicies")}</button>
  </details>
}
