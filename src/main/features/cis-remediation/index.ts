import type { ChangeSetRecord } from "../change-sets/model"
import { startRechecks } from "./recheck"
import { assignsAnything } from "../../../shared/oib/assignments"
import { tenantWriteLabel, TenantWriteConflict } from "../write-lock"
import { reviewCreated, assignCreated, assignmentChoice, assignmentScope, observedTarget, planAssignments } from "./assignments"
import type { RouteModule } from "../../api/host"
import type { FeatureDeps } from "../deps"
import { DOMAINS } from "../domains"
import { featureRoute, FeatureError, optionalText, text, type Body } from "../route"
import { abandonedDialog, applyChangeSet, approveChangeSet, previewChangeSet, rejectChangeSet } from "../change-sets/engine"
import { applyCisRemediation, approveCisRemediation, cisChangeSet, cisRollback, createCisRollback, discardCisDialog, getCisRemediation, listCisRemediations, planCisRemediation, previewCisRemediation, previewCisRollback, syncCisRemediationOutcome } from "./engine"
import { loadWorkspace } from "../../frameworks/workspaces"
import { policyDigest } from "../../frameworks/cis-delivered"
import { parsePolicies } from "../../../shared/frameworks/policies"
import { isDeepStrictEqual } from "node:util"

const idOf = (body: Body): string => {
  const id = text(body, "id", 100)
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new FeatureError("Invalid benchmark deployment")
  return id
}
const hashField = (body: Body, key: string): string => {
  const value = body[key]
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new FeatureError(`${key} is required`)
  return value
}

/** /api/cis-remediation. Forward changes require the tenant’s remediation entitlement. */
export function routes(deps: FeatureDeps): Record<string, RouteModule> {
  return featureRoute("/api/cis-remediation", deps, {
    list: ({ tenantId }) => ({ deployments: listCisRemediations(deps, tenantId) }),
    get: ({ tenantId, body }) => {
      const deployment = getCisRemediation(deps, tenantId, idOf(body))
      const changeSet = deployment.changeSetId ? deps.records.get(DOMAINS.changeSets, tenantId, deployment.changeSetId) : null
      const rollbackChangeSet = deployment.rollbackChangeSetId ? deps.records.get(DOMAINS.changeSets, tenantId, deployment.rollbackChangeSetId) : null
      return { deployment, changeSet, rollbackChangeSet }
    },
    discard: ({ tenantId, body }) => {
      if (!discardCisDialog(deps, tenantId, idOf(body))) throw new FeatureError("Only unsubmitted dialog previews can be discarded.", 409)
      return {}
    },
    retain: ({ tenantId, body, actor }) => {
      const set = cisChangeSet(deps, tenantId, idOf(body))
      if (abandonedDialog(set) || set.status !== "in-review") throw new FeatureError("Only change sets in review can be approved.", 409)
      deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, set.id, row => {
        const { dialogSession: _session, ...retained } = row
        return retained
      }, { actor, reason: "Planned a benchmark deployment" })
      return {}
    },
    "check-again": async ({ tenantId, body, actor }) => {
      const id = idOf(body)
      const set = body.rollback === true ? cisRollback(deps, tenantId, id) : cisChangeSet(deps, tenantId, id)
      if (!set.cisCheck || set.status === "applying" || tenantWriteLabel(tenantId)) throw new FeatureError("The change set changed while the apply started. Review it again.", 409)
      if (set.cisCheck.state !== "checked") {
        deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, set.id,
          row => ({ ...row, cisCheck: { runId: set.cisCheck!.runId, state: "pending" } }), { actor, reason: "Recorded benchmark verification" })
        void deps.recheckCis?.(tenantId, set.id).catch(() => undefined)
      }
      return {}
    },
    plan: async (context) => {
      const { tenantId, body, actor } = context
      const runId = text(body, "runId", 100)
      const entries = loadWorkspace(tenantId, "cis-benchmarks").history.filter(({ assessment }) => assessment.runId === runId)
      const saved = entries[0]
      if (!saved || entries.length !== 1 || saved.assessment.tenantId.toLowerCase() !== tenantId ||
          saved.assessment.frameworkId !== "cis-benchmarks" || saved.assessment.reference !== body.reference ||
          !isDeepStrictEqual(saved.policies.map(policyDigest), parsePolicies(body.policies).map(policyDigest)) ||
          !isDeepStrictEqual(JSON.parse(JSON.stringify(saved.assessment.findings)), body.findings)) {
        throw new FeatureError("The saved assessment does not match this selection. Run the assessment again.", 409)
      }
      const keys = body.selectedFindingKeys
      const create = body.createFindingKeys
      const indexes = body.selectedPolicyIndexes
      if ((keys !== undefined && (!Array.isArray(keys) || keys.some(key => typeof key !== "string"))) ||
          (create !== undefined && (!Array.isArray(create) || create.some(key => typeof key !== "string" || !Array.isArray(keys) || !keys.includes(key)))) ||
          (indexes !== undefined && (!Array.isArray(indexes) || indexes.some(index => !Number.isInteger(index))))) {
        throw new FeatureError("A selected finding is not part of this assessment.")
      }
      const deployment = await planCisRemediation(deps, tenantId, {
        title: text(body, "title", 200), reference: saved.assessment.reference,
        benchmarkName: optionalText(body, "benchmarkName", 200),
        dialog: body.dialog === true, runId, policies: saved.policies, findings: saved.assessment.findings,
        selectedFindingKeys: keys as string[] | undefined,
        createFindingKeys: create as string[] | undefined,
        replaceTargets: body.replaceTargets as Record<string, string[]> | undefined,
        selectedPolicyIndexes: indexes as number[] | undefined,
      }, actor)
      return { deployment }
    },
    preview: async (context) => previewCisRemediation(deps, context.tenantId, idOf(context.body)),
    "assignment-scope": assignmentScope,
    "assignment-plan": async context => {
      const target = observedTarget(context)
      const deployment = await planAssignments(context, assignmentChoice(context.body), [{ ...target, created: false, base: hashField(context.body, "base") }], { runId: target.runId, reference: target.reference })
      return { deployment }
    },
    "assignment-continue": async context => {
      const { tenantId, body } = context
      const deployment = getCisRemediation(deps, tenantId, idOf(body))
      const changeSet = cisChangeSet(deps, tenantId, deployment.id)
      if (!deployment.pendingAssignment || changeSet.status !== "applied") throw new FeatureError("No assignment changes were selected.")
      const existing = listCisRemediations(deps, tenantId).find(item => item.assignmentOf === deployment.id && item.changeSetId && !["rejected", "stale"].includes(item.status))
      if (existing) {
        const linked = cisChangeSet(deps, tenantId, existing.id)
        if (!["in-review", "approved"].includes(linked.status)) return { deployment: existing }
        const preview = await previewChangeSet(deps, tenantId, linked.id)
        if (!preview.blockers.length) return { deployment: existing }
        await rejectChangeSet(deps, tenantId, linked.id, {}, context.actor)
        syncCisRemediationOutcome(deps, tenantId, existing.id)
      }
      return { deployment: await reviewCreated(context, deployment.pendingAssignment, { deployment, changeSet }, true) }
    },
    fix: async context => {
      const { tenantId, body, actor } = context
      const assignment = body.assignment === undefined ? null : assignmentChoice(body)
      const id = idOf(body)
      const contentHash = hashField(body, "contentHash")
      const targetFingerprint = hashField(body, "targetFingerprint")
      if (body.confirm !== true) throw new FeatureError("Confirmation is required.")
      if (assignment && !assignsAnything(assignment)) throw new FeatureError("No assignment changes were selected.")
      const active = tenantWriteLabel(tenantId)
      if (active) throw new TenantWriteConflict(active)
      await approveCisRemediation(deps, tenantId, id, { oneClick: true, contentHash, targetFingerprint }, actor)
      if (assignment) deps.records.update<import("./engine").CisRemediationRecord>(DOMAINS.cisRemediations, tenantId, id,
        row => ({ ...row, pendingAssignment: assignment }), { actor, reason: "Planned a benchmark deployment" })
      // Share one comparison across a verified create and its linked assignment.
      const pending: string[] = []
      const batch = { ...deps, recheckCis: async (_tenant: string, set: string) => { pending.push(set) } }
      try {
        const applied = await applyCisRemediation(batch, tenantId, id, { contentHash, targetFingerprint, confirmed: true }, actor)
        if (!assignment) return applied
        if (applied.changeSet.status !== "applied") return { ...applied, assignmentError: "Assignments were not applied. Review them after retrying." }
        try {
          return { ...applied, assignment: await assignCreated({ ...context, deps: batch }, assignment, applied) }
        } catch (e) {
          return { ...applied, assignmentError: e instanceof Error ? e.message : String(e) }
        }
      } finally {
        for (const set of pending) void deps.recheckCis?.(tenantId, set).catch(() => undefined)
      }
    },
    approve: async (context) => {
      const changeSet = await approveCisRemediation(deps, context.tenantId, idOf(context.body), { contentHash: hashField(context.body, "contentHash"), targetFingerprint: hashField(context.body, "targetFingerprint"), reviewer: optionalText(context.body, "reviewer", 200), note: optionalText(context.body, "note", 2000) }, context.actor)
      return { deployment: syncCisRemediationOutcome(deps, context.tenantId, idOf(context.body)), changeSet }
    },
    reject: async (context) => {
      const changeSet = cisChangeSet(deps, context.tenantId, idOf(context.body))
      await rejectChangeSet(deps, context.tenantId, changeSet.id, { reviewer: optionalText(context.body, "reviewer", 200), note: optionalText(context.body, "note", 2000) }, context.actor)
      return { deployment: syncCisRemediationOutcome(deps, context.tenantId, idOf(context.body)) }
    },
    apply: async (context) => applyCisRemediation(deps, context.tenantId, idOf(context.body), { contentHash: hashField(context.body, "contentHash"), confirmed: context.body.confirm === true }, context.actor),
    retry: async (context) => applyCisRemediation(deps, context.tenantId, idOf(context.body), { contentHash: hashField(context.body, "contentHash"), confirmed: context.body.confirm === true }, context.actor),
    "rollback-preview": async (context) => previewCisRollback(deps, context.tenantId, idOf(context.body)),
    "rollback-create": async (context) => {
      const id = idOf(context.body)
      const rollback = await createCisRollback(deps, context.tenantId, id, { acknowledged: context.body.acknowledged === undefined ? undefined : hashField(context.body, "acknowledged"), title: optionalText(context.body, "title", 200), ticket: optionalText(context.body, "ticket", 200) }, context.actor)
      return { deployment: getCisRemediation(deps, context.tenantId, id), changeSet: rollback }
    },
    "rollback-review": ({ tenantId, body }) => previewChangeSet(deps, tenantId, cisRollback(deps, tenantId, idOf(body)).id),
    "rollback-approve": async ({ tenantId, body, actor }) => ({ changeSet: await approveChangeSet(deps, tenantId, cisRollback(deps, tenantId, idOf(body)).id, { contentHash: hashField(body, "contentHash"), targetFingerprint: hashField(body, "targetFingerprint"), reviewer: optionalText(body, "reviewer", 200), note: optionalText(body, "note", 2000) }, actor) }),
    "rollback-reject": async ({ tenantId, body, actor }) => ({ changeSet: await rejectChangeSet(deps, tenantId, cisRollback(deps, tenantId, idOf(body)).id, { reviewer: optionalText(body, "reviewer", 200), note: optionalText(body, "note", 2000) }, actor) }),
    "rollback-apply": async ({ tenantId, body, actor }) => ({ changeSet: await applyChangeSet(deps, tenantId, cisRollback(deps, tenantId, idOf(body)).id, { contentHash: hashField(body, "contentHash"), confirmed: body.confirm === true }, actor) }),
  })
}

export const start = startRechecks
