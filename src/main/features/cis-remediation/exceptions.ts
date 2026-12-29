import { exceptionKey, isActive, localDate } from "../../../shared/frameworks/cis-exceptions"
import { kitLevelForPolicy } from "../../../shared/frameworks/cis-flow"
import { packBenchmark } from "../../../shared/frameworks/cis-readiness"
import { loadWorkspace, type FrameworkWorkspace } from "../../frameworks/workspaces"
import type { BaselinePolicy, Finding, RecordJson } from "../../../shared/frameworks/policies"
import type { ChangeSetRecord } from "../change-sets/model"
import type { FeatureDeps } from "../deps"
import { DOMAINS } from "../domains"
import type { CisRemediationRecord } from "./engine"

export function plannedIdentities(policies: BaselinePolicy[], findings: Finding[], whole: ReadonlySet<number>): string[] {
  const { benchmark, version } = packBenchmark(policies)
  const keys = new Set(findings.map(f => exceptionKey(benchmark, version, kitLevelForPolicy(policies[f.policyIndex]), f.policyName, f.settingId)))
  // Whole-policy creation sends every root in the parsed pack, including hidden settings.
  for (const index of whole) {
    const policy = policies[index]!
    for (const setting of policy.settings) {
      const id = (setting.settingInstance as RecordJson).settingDefinitionId as string
      keys.add(exceptionKey(benchmark, version, kitLevelForPolicy(policy), policy.name, id))
    }
  }
  return [...keys]
}

export function exceptionBlockers(workspace: FrameworkWorkspace, keys: string[] | undefined): string[] {
  const today = localDate()
  const exceptions = workspace.exceptions ?? []
  const planned = new Set(keys)
  if (!keys && exceptions.some(e => isActive(e, today))) return ["The saved assessment does not match this selection. Run the assessment again."]
  if (exceptions.some(e => isActive(e, today) && planned.has(exceptionKey(e.benchmark, e.version, e.level, e.policyName, e.settingId)))) {
    return ["An active CIS exception protects this selection. Review exclusions and plan again."]
  }
  return []
}

/** Protect both retained plans and one-click fixes. Assignment-only reviews and rollback
 * have their own safeguards and never apply the benchmark's configuration values. */
export function cisExceptionBlockers(deps: FeatureDeps, set: ChangeSetRecord): string[] {
  if (set.origin.workflow !== "cis-remediation" || set.kind !== "change" || set.operations.every(op => op.assignmentBase)) return []
  const workspace = loadWorkspace(set.targetTenantId, "cis-benchmarks")
  if (!workspace.exceptions?.length) return []
  const deployment = set.origin.recordId ? deps.records.get<CisRemediationRecord>(DOMAINS.cisRemediations, set.targetTenantId, set.origin.recordId) : null
  let keys = deployment?.exceptionKeys
  // Older reviews can still use their source assessment. A missing or ambiguous source
  // cannot establish that the plan leaves accepted settings untouched.
  if (!keys && deployment?.runId) {
    const entries = workspace.history.filter(entry => entry.assessment.runId === deployment.runId)
    if (entries.length === 1) {
      const entry = entries[0]!
      const selected = new Set(deployment.items.flatMap(item => item.findingKeys))
      const whole = new Set(deployment.items.filter(item => !item.findingKeys.length).map(item => item.policyIndex))
      const findings = entry.assessment.findings.filter(f => selected.has(f.key))
      if (findings.length === selected.size && [...whole].every(index => entry.policies[index])) {
        keys = plannedIdentities(entry.policies, findings, whole)
      }
    }
  }
  return exceptionBlockers(workspace, keys)
}
