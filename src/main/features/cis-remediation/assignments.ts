import { assignmentsUnread } from "../../../shared/intune/read"
import { typeForFolder, type Item } from "../../../shared/intune/registry"
import { filterPlatformFor, assignmentsFor, conflictingGroups, directAssignments, mergeAssignments, parseSpec, sameAssignments, targetOfAssignment, type OibAssignmentSpec } from "../../../shared/oib/assignments"
import { checkSpec } from "../../oib/assignments"
import { assignmentNames } from "../promotion/targets"
import { loadWorkspace } from "../../frameworks/workspaces"
import { FrameworkError } from "../../frameworks/service"
import { createChangeSet, gatedGraph, type OperationInput } from "../change-sets/engine"
import { readCurrent } from "../change-sets/graph"
import { snapshotHash } from "../change-sets/model"
import { DOMAINS } from "../domains"
import { FeatureError, text, type ActionContext, type Body } from "../route"
import { applyCisRemediation, approveCisRemediation, previewCisRemediation, requireCisBenchmarksEnabled, type CisRemediationRecord } from "./engine"

const type = typeForFolder("ConfigurationPolicies")!
const changed = () => new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)

export function assignmentChoice(body: Body) {
  let spec: OibAssignmentSpec
  try { spec = parseSpec(body.assignment) } catch (e) { throw new FeatureError(String((e as Error).message)) }
  if ((spec.allDevices || spec.allUsers) && body.confirmBroad !== true) throw new FeatureError("Confirm the assignment to All devices or All users.")
  return spec
}

interface Target {
  id: string
  base: string
  keys: string[]
  created: boolean
}

/** A policy ID is admitted only by a saved observation or a verified create in this deployment. */
export function observedTarget({ body, tenantId }: ActionContext) {
  const runId = text(body, "runId", 100)
  const id = text(body, "policyId", 100)
  const entries = loadWorkspace(tenantId, "cis-benchmarks").history.filter(entry => entry.assessment.runId === runId)
  const saved = entries[0]
  const finding = saved?.assessment.findings.find(item => item.key === body.findingKey)
  if (entries.length !== 1 || !saved || !finding?.observed.some(item => item.policyId === id)) throw changed()
  return { runId, reference: saved.assessment.reference, id, keys: [finding.key] }
}

async function currentScope(context: ActionContext, id: string) {
  const { deps, tenantId } = context
  requireCisBenchmarksEnabled(tenantId)
  const graph = gatedGraph(await deps.graph(tenantId), "cis-remediation", tenantId)
  const live = await readCurrent(graph, type, id)
  if (!live || !Array.isArray(live.assignments) || assignmentsUnread(type, live)) throw changed()
  const current = directAssignments(live.assignments)
  if (current.length !== live.assignments.length) throw new FeatureError("Manage inherited assignments in the policy set.")
  if (new Set(current.map(targetOfAssignment)).size !== current.length || current.some(item => !targetOfAssignment(item))) throw changed()
  return { live, current, graph, base: snapshotHash(type, live) }
}

export async function assignmentScope(context: ActionContext) {
  const target = observedTarget(context)
  const { live, current, base, graph } = await currentScope(context, target.id)
  return { base, current, name: live.name, names: await assignmentNames(graph, current, []).catch(() => ({})) }
}

/** Every assignment gets its own reviewed, backed-up operation and rollback capture.
 * For a new policy the linked set can only be frozen once its ID has been read back. */
export async function planAssignments(context: ActionContext, spec: OibAssignmentSpec, targets: Target[], source: {
  runId: string | null; reference: string; assignmentOf?: string
}) {
  const { deps, tenantId, actor, body } = context
  const operations: OperationInput[] = []
  const items: CisRemediationRecord["items"] = []
  for (const target of targets) {
    const { live, graph, current, base } = await currentScope(context, target.id)
    if (base !== target.base || (target.created && current.length)) throw changed()
    const platform = String(live.platforms).toLowerCase()
    if (platform !== "windows10" && platform !== "macos") throw changed()
    const filterPlatform = filterPlatformFor(type.folder, platform === "macos" ? "macos" : "windows")
    if (Object.keys(spec.filters).some(key => key !== filterPlatform)) throw new FeatureError("Choose a filter for this policy platform.")
    const checked = await checkSpec(graph, spec).catch(e => {
      if (e instanceof FrameworkError) throw new FeatureError(e.message, e.status)
      throw e
    })
    const additions = assignmentsFor({ folder: type.folder }, platform === "macos" ? "macos" : "windows", checked.spec)
    if (additions.notes.length || (Object.keys(spec.filters).length && !additions.filter)) throw changed()
    const removals = !target.created && Array.isArray(body.removeTargets) ? body.removeTargets : []
    if (body.confirmRemoval !== true && current.some(entry => removals.includes(targetOfAssignment(entry)) &&
        String((entry.target as Item)["@odata.type"]).endsWith("exclusionGroupAssignmentTarget"))) throw new FeatureError("Confirm that removing the exclusion can widen access.")
    const retained = current.filter(entry => !removals.includes(targetOfAssignment(entry)))
    if (additions.assignments.some(item => retained.some(old => targetOfAssignment(old) === targetOfAssignment(item)))) throw new FeatureError("This group or audience is already targeted.")
    const merged = mergeAssignments(retained, additions.assignments, { keepExisting: true })
    if (sameAssignments(current, merged)) throw new FeatureError("No assignment changes were selected.")
    if (conflictingGroups(merged).length) throw new FeatureError("A group cannot be both included and excluded.")
    operations.push({ folder: type.folder, action: "update", targetId: target.id, proposed: live, assignments: merged, assignmentBase: base })
    items.push({ policyIndex: items.length, action: "update", policyName: String(live.name), targetName: String(live.name), targetId: target.id, findingKeys: target.keys, assignedExposure: current.length > 0, assignmentCount: current.length })
  }
  if (!operations.length) throw changed()
  const title = text(body, "assignmentTitle", 200)
  const record = deps.records.create<CisRemediationRecord>(DOMAINS.cisRemediations, tenantId, {
    ...source, tenantId, title, status: "in-review", summary: title, changeSetId: null, rollbackChangeSetId: null, items,
  }, { actor, reason: "Planned a benchmark deployment" })
  const set = await createChangeSet(deps, tenantId, { title, origin: { workflow: "cis-remediation", recordId: record.id }, operations }, actor).catch(error => {
    deps.records.remove(DOMAINS.cisRemediations, tenantId, record.id)
    throw error
  })
  return deps.records.update<CisRemediationRecord>(DOMAINS.cisRemediations, tenantId, record.id, row => ({ ...row, changeSetId: set.id }), { actor, reason: "Froze the benchmark deployment into a change set" })!
}

export async function reviewCreated(context: ActionContext, spec: OibAssignmentSpec, applied: Awaited<ReturnType<typeof applyCisRemediation>>, refresh = false) {
  const { deployment, changeSet } = applied
  const targets = changeSet.operations.flatMap((op, index) => {
    if (op.action !== "create") return []
    const result = changeSet.results[op.key]
    if (result?.status !== "verified" || !result.objectId || !result.readBackHash) throw changed()
    return [{ id: result.objectId, keys: deployment.items[index]!.findingKeys, created: true, base: result.readBackHash }]
  })
  // Only an explicit continuation gets a new preview. The automatic path
  // remains bound to the hash of the verified create and an empty scope.
  if (refresh) for (const target of targets) target.base = (await currentScope(context, target.id)).base
  return planAssignments(context, spec, targets, { assignmentOf: deployment.id, runId: deployment.runId, reference: deployment.reference })
}

export async function assignCreated(context: ActionContext, spec: OibAssignmentSpec, applied: Awaited<ReturnType<typeof applyCisRemediation>>) {
  const { deps, tenantId, actor } = context
  const { changeSet } = applied
  const child = await reviewCreated(context, spec, applied)
  const { changeSet: preview } = await previewCisRemediation(deps, tenantId, child.id)
  if (preview.operations.some(op => op.diff.length || op.assignments?.current?.length !== 0 || !op.assignments.proposed.length)) throw changed()
  const { contentHash, targetFingerprint } = preview
  await approveCisRemediation(deps, tenantId, child.id, { contentHash, targetFingerprint }, actor)
  return applyCisRemediation(deps, tenantId, child.id, { contentHash, targetFingerprint, confirmed: true, linkedCheckId: changeSet.cisCheck?.runId }, actor)
}
