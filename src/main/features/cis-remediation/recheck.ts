import { assessPolicySet, cisBenchmarksAllowed, landscape, requireDeliveredCisPolicies, tokenFor } from "../../frameworks/service"
import { loadWorkspace, saveWorkspace, workspaceCapacity } from "../../frameworks/workspaces"
import { policyDigest } from "../../frameworks/cis-delivered"
import { canRead, withTenantConnection, type FeatureDeps } from "../deps"
import { DOMAINS } from "../domains"
import type { ChangeSetRecord } from "../change-sets/model"
import type { CisRemediationRecord } from "./engine"

const frameworkId = "cis-benchmarks"
type Check = NonNullable<ChangeSetRecord["cisCheck"]>

async function readTenant(tenantId: string, appId: string, guard: () => void) {
  guard()
  const { token } = await tokenFor({ tenantId, appId })
  return landscape(token, undefined, guard)
}

/** The attempt ID is also the saved run ID. A crash between saving the run and
 * recording the result, or a linked assignment, reuses that same comparison. */
export async function recheck(deps: FeatureDeps, tenantId: string, id: string, read = readTenant) {
  const set = deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id)
  const check = set?.cisCheck
  if (!set || !check || check.state !== "pending" || set.origin.workflow !== "cis-remediation" || !set.origin.recordId) return
  const deployment = deps.records.get<CisRemediationRecord>(DOMAINS.cisRemediations, tenantId, set.origin.recordId)
  if (!deployment || deployment.tenantId !== tenantId || deployment.changeSetId !== (set.rollbackOf ?? id)) return
  const { runId } = check
  const complete = (result: Check) => deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id,
    row => row.cisCheck?.runId === runId ? { ...row, cisCheck: result } : row,
    { actor: null, reason: "Recorded benchmark verification" })
  const guard = () => {
    if (!cisBenchmarksAllowed(tenantId) || !canRead(deps, tenantId)) throw new Error()
  }
  try {
    const workspace = loadWorkspace(tenantId, frameworkId)
    let saved = workspace.history.find(item => item.assessment.runId === runId)
    if (!saved) {
      const source = workspace.history.find(item => item.assessment.runId === deployment.runId)
      const tenant = deps.tenant(tenantId)
      if (!source || !source.policies.length || source.assessment.reference !== deployment.reference ||
          tenant?.tenantId.toLowerCase() !== tenantId || workspaceCapacity(workspace).full) throw new Error()
      guard()
      const { policies } = source
      requireDeliveredCisPolicies(tenantId, policies)
      const current = await withTenantConnection(deps, tenantId, () => read(tenantId, tenant.clientId, guard))
      guard()
      const latest = loadWorkspace(tenantId, frameworkId)
      const original = latest.history.find(item => item.assessment.runId === deployment.runId)
      if (!original || original.policies.map(policyDigest).join() !== policies.map(policyDigest).join()) throw new Error()
      saved = latest.history.find(item => item.assessment.runId === runId)
      if (!saved) {
        saved = { assessment: assessPolicySet({ tenantId, frameworkId, runId, reference: deployment.reference, policies, current }), policies }
        latest.history.unshift(saved)
        saveWorkspace(latest)
      }
    }
    const keys = new Set(deployment.items.flatMap(item => item.findingKeys))
    const findings = saved.assessment.findings.filter(f => keys.has(f.key) || (!keys.size && deployment.items.some(item => item.policyIndex === f.policyIndex)))
      .map(({ key, settingId, status, observed }) => ({ key, settingId, status, scope: observed.map(({ policyName, targeting }) => ({ policyName, targeting })) }))
    complete({ runId, state: "checked", findings })
  } catch {
    complete({ runId, state: "unavailable" })
  }
}

export function startRechecks(deps: FeatureDeps) {
  deps.recheckCis = (tenantId, id) => recheck(deps, tenantId, id)
  const resume = async () => {
    for (const tenantId of deps.tenants()) {
      if (!canRead(deps, tenantId)) continue
      for (const set of deps.records.list<ChangeSetRecord>(DOMAINS.changeSets, tenantId)) {
        if (set.cisCheck?.state === "pending") await deps.recheckCis?.(tenantId, set.id)
      }
    }
  }
  void resume().catch(() => undefined)
  return () => { delete deps.recheckCis }
}
