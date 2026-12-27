import { isHistoryFullError, MAX_WORKSPACE_HISTORY } from "../../../shared/frameworks/workspace-history"
import { abandonedDialog, rejectChangeSet } from "../change-sets/engine"
import { syncCisRemediationOutcome } from "./engine"
import { tenantWriteLabel, writeGeneration } from "../write-lock"
import { assessPolicySet, cisBenchmarksAllowed, landscape, requireDeliveredCisPolicies, tokenFor } from "../../frameworks/service"
import { loadWorkspace, saveWorkspace, setWorkspaceCheckProvider, workspaceCapacity } from "../../frameworks/workspaces"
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
  if (!set || set.status === "applying" || tenantWriteLabel(tenantId) || !check || check.state !== "pending" || set.origin.workflow !== "cis-remediation" || !set.origin.recordId) return
  const deployment = deps.records.get<CisRemediationRecord>(DOMAINS.cisRemediations, tenantId, set.origin.recordId)
  if (!deployment || deployment.tenantId !== tenantId || deployment.changeSetId !== (set.rollbackOf ?? id)) return
  const { runId } = check
  const generation = writeGeneration(tenantId)
  const outdated = () => {
    const latest = deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id)
    return generation !== writeGeneration(tenantId) || tenantWriteLabel(tenantId) || latest?.status === "applying" ||
      latest?.cisCheck?.runId !== runId || latest.cisCheck.state !== "pending"
  }
  const complete = (result: Check) => deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id,
    row => row.cisCheck?.runId === runId ? { ...row, cisCheck: result } : row,
    { actor: null, reason: "Recorded benchmark verification" })
  let reason: Check["reason"] = "pack"
  const guard = () => {
    if (outdated() || !cisBenchmarksAllowed(tenantId) || !canRead(deps, tenantId)) throw new Error()
  }
  if (!canRead(deps, tenantId)) return
  try {
    const workspace = loadWorkspace(tenantId, frameworkId)
    let saved = workspace.history.find(item => item.assessment.runId === runId)
    if (!saved) {
      const source = workspace.history.find(item => item.assessment.runId === deployment.runId)
      const tenant = deps.tenant(tenantId)
      if (!source || !source.policies.length || source.assessment.reference !== deployment.reference ||
          tenant?.tenantId.toLowerCase() !== tenantId) throw new Error()
      const capacity = workspaceCapacity(workspace)
      if (capacity.full) return void complete({ runId, state: "unavailable", reason: "history", historyLimit: capacity.reason ?? "size", historyUpdatedAt: workspace.updatedAt })
      reason = "access"
      guard()
      const { policies } = source
      reason = "pack"
      requireDeliveredCisPolicies(tenantId, policies)
      reason = "read"
      const current = await withTenantConnection(deps, tenantId, () => read(tenantId, tenant.clientId, guard))
      guard()
      reason = "pack"
      const latest = loadWorkspace(tenantId, frameworkId)
      const original = latest.history.find(item => item.assessment.runId === deployment.runId)
      if (!original || original.policies.map(policyDigest).join() !== policies.map(policyDigest).join()) throw new Error()
      saved = latest.history.find(item => item.assessment.runId === runId)
      if (!saved) {
        saved = { assessment: assessPolicySet({ tenantId, frameworkId, runId, reference: deployment.reference, policies, current }), policies }
        latest.history.unshift(saved)
        reason = "history"
        try { saveWorkspace(latest) } catch (error) {
          if (!(error instanceof Error && isHistoryFullError(error.message))) throw error
          const historyCount = latest.history.length - 1
          return void complete({ runId, state: "unavailable", reason: "history", historyLimit: historyCount >= MAX_WORKSPACE_HISTORY ? "count" : "size", historyUpdatedAt: latest.updatedAt })
        }
      }
    }
    const keys = new Set(deployment.items.flatMap(item => item.findingKeys))
    const findings = saved.assessment.findings.filter(f => keys.has(f.key) || (!keys.size && deployment.items.some(item => item.policyIndex === f.policyIndex)))
      .map(({ key, settingId, status, observed }) => ({ key, settingId, status, scope: observed.map(({ policyName, targeting }) => ({ policyName, targeting })) }))
    complete({ runId, state: "checked", findings })
  } catch (error) {
    if (outdated()) return
    if (!cisBenchmarksAllowed(tenantId)) return void complete({ runId, state: "unavailable", reason: "plan" })
    if (!canRead(deps, tenantId)) reason = "access"
    const failures = (check.failures ?? 0) + 1
    if (error instanceof Error && "status" in error && [401, 403].includes(Number(error.status))) reason = "access"
    const transient = reason === "read" || reason === "access"
    const delay = Math.min(300000, 15000 * 2 ** Math.min(failures - 1, 5))
    complete({ runId, state: transient ? "pending" : "unavailable", reason, failures,
      ...(transient ? { retryAt: Date.now() + delay } : {}) })
  }
}

export function startRechecks(deps: FeatureDeps) {
  // Resolve from the journal on every cleanup, including after a restart or rollback.
  setWorkspaceCheckProvider(tenantId => deps.records.list<ChangeSetRecord>(DOMAINS.changeSets, tenantId).flatMap(set => {
    const check = set.cisCheck
    if (set.status !== "applying" && check?.state !== "pending" && !(check?.state === "unavailable" && check.reason === "history")) return []
    if (set.origin.workflow !== "cis-remediation" || !set.origin.recordId) return []
    const deployment = deps.records.get<CisRemediationRecord>(DOMAINS.cisRemediations, tenantId, set.origin.recordId)
    if (!deployment?.runId || deployment.tenantId !== tenantId || deployment.changeSetId !== (set.rollbackOf ?? set.id)) return []
    return [{ id: set.id, title: set.title, runId: deployment.runId }]
  }))
  // Serialize linked operations by run ID so a second reader reuses the saved run.
  const queue = new Map<string, Promise<void>>()
  const pending = new Map<string, string>()
  let stopped = false
  const schedule = (tenantId: string, id: string) => {
    const set = deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id)
    if (!set?.cisCheck || set.cisCheck.state !== "pending" || stopped) return Promise.resolve()
    const key = set.cisCheck.runId
    pending.set(id, tenantId)
    const next = (queue.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (stopped || !canRead(deps, tenantId)) return
      await recheck(deps, tenantId, id)
      if (deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id)?.cisCheck?.state !== "pending") pending.delete(id)
    }).finally(() => { if (queue.get(key) === next) queue.delete(key) })
    queue.set(key, next)
    return next
  }
  deps.recheckCis = schedule
  const scan = () => {
    for (const tenant of deps.tenants()) {
      if (seen.has(tenant)) continue
      try {
        for (const set of deps.records.list<ChangeSetRecord>(DOMAINS.changeSets, tenant)) {
          if (abandonedDialog(set) && set.origin.recordId) {
            const id = set.origin.recordId
            void rejectChangeSet(deps, tenant, set.id, { note: "Abandoned review. Open a new preview." }, null)
              .then(() => syncCisRemediationOutcome(deps, tenant, id)).catch(() => seen.delete(tenant))
          }
          if (set.cisCheck?.state === "pending") pending.set(set.id, tenant)
        }
        seen.add(tenant)
      } catch { /* Retry once the tenant store opens. */ }
    }
  }
  const seen = new Set<string>()
  const resume = () => {
    if (deps.tenants().some(t => !seen.has(t))) scan()
    for (const [id, tenant] of pending) {
      if (!canRead(deps, tenant)) continue
      const check = deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenant, id)?.cisCheck
      if (!check || check.state !== "pending") pending.delete(id)
      else if ((check.retryAt ?? 0) <= Date.now() && !tenantWriteLabel(tenant) && !queue.has(check.runId)) void schedule(tenant, id).catch(() => undefined)
    }
  }
  const tick = () => {
    try { resume() } catch { /* The local store may be temporarily unavailable. */ }
  }
  tick()
  const timer = setInterval(tick, 15000)
  timer.unref()
  return () => { stopped = true; setWorkspaceCheckProvider(); clearInterval(timer); delete deps.recheckCis }
}
