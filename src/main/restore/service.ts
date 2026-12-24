import { enrollmentPolicy } from "../../shared/intune/entra-scope"
import { addsGroupsFromOff, enrollmentNotices, enrollmentPlan, resolveEnrollmentGroups } from "./enrollment-scope"
import { isTenuVaultApp } from "../../shared/tenant-connection"
import { configurationPayload, isEntraConfiguration, configurationApproval, configurationConfirmation, configurationDifference } from "./entra-configuration"
import { randomUUID } from "node:crypto"
import { typeForFolder, restoreCapability } from "../../shared/intune/registry"
import { operationProtections, restoreMatrixRow } from "../../shared/intune/restore-matrix"
import { canBackUp, restorePermissionBlocker, type ServiceSelection } from "../../shared/services/modules"
import { mappedReference } from "../../shared/intune/restore-references"
import { RestoreSafetyError } from "../../shared/intune/restore-guards"
import { requireRestoreActor, restorePermissions, type RestoreAuthorization } from "./restore-actor"
import { guardedGraphIO } from "./graph-io"
import { GuardedRunJournal, executeGuardedRun, restoreFingerprint, type GuardedRun, type GuardedStep } from "./guarded-run"
import { RecoveryAccounts, resolveRestoreActor, resolveSafetyReferences } from "./safety-resolvers"
import { safetyReader } from "./safety-reader"
import { referenceMatches, referenceScanTypes } from "./reference-scanner"
import type { IdentityRestoreRequest } from "./dispatch"
import type { RestoreOutcome } from "../../portal/lib/policies/graph-restore"

export interface RestoreConnection { auditActor?: { username: string; name?: string }; token: string; authorization?: RestoreAuthorization; tenantId: string; clientId: string; userId: string }
export class IdentityRestoreService {
  /** `requireUpdate` checks the current plan for an in-place update. The saved run decides the operation, never the request. */
  constructor(private readonly journal: GuardedRunJournal, private readonly recovery: RecoveryAccounts, private readonly connection: (tenant: string) => Promise<RestoreConnection>, private readonly fetchImpl: typeof fetch = fetch, private readonly requireUpdate?: (tenant: string) => Promise<void>, private readonly selection?: (tenant: string) => ServiceSelection) {}
  private async context(tenant: string, readOnly = false, folder?: string, operation: GuardedStep["operation"] = "update") {
    const connection = await this.connection(tenant)
    if (connection.tenantId.toLowerCase() !== tenant.toLowerCase()) throw new RestoreSafetyError("This connection belongs to another tenant.")
    const reader = safetyReader(connection.token, this.fetchImpl)
    // Refuse app-only tokens before even the safety reads.
    const granted = restorePermissions(connection.token, connection.authorization?.scopes)
    const permissionBlocker = !readOnly && folder ? restorePermissionBlocker(folder, granted, connection.clientId) : undefined
    if (folder && enrollmentPolicy(folder) && granted?.kind === "application" && permissionBlocker) throw new RestoreSafetyError(permissionBlocker)
    requireRestoreActor(connection.token, connection, connection.authorization)
    if (permissionBlocker) throw new RestoreSafetyError(permissionBlocker)
    const protections = folder ? operationProtections(folder, operation) : undefined
    const actorReader = isTenuVaultApp(connection.clientId) ? safetyReader(connection.token, this.fetchImpl, "beta") : reader
    const actor = await resolveRestoreActor(actorReader, connection, readOnly || protections?.length === 0 ? [] : this.recovery.get(tenant), protections)
    const io = guardedGraphIO(connection.token, actor, (step, current, desired) => resolveSafetyReferences(reader, step, current, desired), this.fetchImpl, (mappings, signal) => {
      // Reference reporting is advisory. Do not probe unrelated services outside the token's scopes.
      const types = referenceScanTypes(this.selection?.(tenant), folder => !!granted && canBackUp(folder, granted))
      if (!granted || types.some(type => !canBackUp(type.folder, granted))) throw new Error("Reference scan read access is unavailable")
      return referenceMatches(connection.token, mappings, this.fetchImpl, { signal, types })
    }, connection.authorization)
    return { actor, io }
  }
  /** Called by trusted preview builders only. A renderer never supplies fingerprints or an actor. */
  async prepare(tenant: string, request: IdentityRestoreRequest, operation: GuardedStep["operation"], targetId?: string, allowRemoval = false): Promise<GuardedRun> {
    const folder = request.path.split("/")[1] ?? ""
    if (["Users", "Groups"].includes(folder)) throw new RestoreSafetyError("Use the separate directory review and batch executor.")
    const type = typeForFolder(folder)
    if (!type || type.restoreSafety !== "identity" || restoreCapability(type) === "none") throw new RestoreSafetyError("This type remains backup-only.")
    if (operation === "create" && restoreCapability(type) === "singleton") throw new RestoreSafetyError("This setting can only be replaced in place.")
    const contract = restoreMatrixRow(folder)?.[operation]
    if (!contract || (!isEntraConfiguration(folder) && Object.keys(request.snapshot).some(key => ![...contract.properties, "id", "@odata.type"].includes(key)))) throw new RestoreSafetyError("This snapshot needs a reviewed request builder before restoring.")
    const { actor, io } = await this.context(tenant, false, folder, operation)
    // These per-policy reviews explicitly restore only the named metadata subset.
    // The full backup fingerprint still binds confirmation to the original source.
    const candidate = folder === "EntraCompanyBranding" ? Object.fromEntries(contract.properties.filter(key => key in request.snapshot).map(key => [key, request.snapshot[key]!])) : request.snapshot
    const step: GuardedStep = { key: "configuration", folder, sourceId: String(request.snapshot.id ?? ""), operation, targetId, allowRemoval, properties: contract.properties, desired: isEntraConfiguration(folder) ? configurationPayload(folder, operation, candidate) : Object.fromEntries(contract.properties.filter(key => key in request.snapshot).map(key => [key, request.snapshot[key]!])), preview: "", requires: [] }
    if (operation === "create" && isEntraConfiguration(folder) && await io.read({ ...step, targetId: step.sourceId }, step.sourceId)) throw new RestoreSafetyError("The original policy still exists. Choose replacement and review its current values instead of recreating it.")
    const mappings = this.journal.mappings(tenant)
    step.targetId = mappedReference(mappings, "objectId", folder, step.sourceId) ?? targetId ?? (operation === "update" ? step.sourceId : undefined)
    if (enrollmentPolicy(folder)) {
      step.properties = [...contract.properties, "includedGroups"]
      step.enrollmentSources = step.desired.includedGroups as string[]
      step.desired.includedGroups = await resolveEnrollmentGroups(io.token, this.fetchImpl, tenant, step.enrollmentSources)
    }
    const live = await io.read(step, step.targetId)
    if (enrollmentPolicy(folder) && live) step.enrollmentNotices = enrollmentNotices(request.snapshot, live)
    step.preview = restoreFingerprint(live)
    const run: GuardedRun = { version: 1, id: randomUUID(), tenant, actor, origin: request.origin, source: { path: request.path, fingerprint: restoreFingerprint(request.snapshot) }, entries: [{ step, state: "pending" }], mappings }
    this.journal.save(run)
    return run
  }
  /** Trusted per-item flow only. No bulk restore caller can supply an approval. */
  async review(tenant: string, id: string) {
    const run = this.journal.load(tenant, id)
    if (!run || run.entries.length !== 1) throw new RestoreSafetyError("This restore preview is unavailable.")
    const step = run.entries[0]!.step
    const { io } = await this.context(tenant, false, step.folder, step.operation)
    const current = await io.read(step, step.targetId)
    if (restoreFingerprint(current) !== step.preview) throw new RestoreSafetyError("The tenant changed after this preview. Preview this item again.")
    const warnings = enrollmentPolicy(step.folder) && current ? enrollmentPlan(step, current).warnings : undefined
    return { warnings, kind: configurationConfirmation(step.folder), fingerprint: configurationApproval(step, run), changes: configurationDifference(step, current) }
  }
  async confirm(tenant: string, id: string, fingerprint: string): Promise<void> {
    const review = await this.review(tenant, id)
    const run = this.journal.load(tenant, id)!
    if (review.fingerprint !== fingerprint || run.entries[0]!.state !== "pending") throw new RestoreSafetyError("This confirmation no longer matches the pending preview.")
    run.entries[0]!.step.confirmation = { kind: review.kind, fingerprint }
    this.journal.save(run)
  }
  async restore(tenant: string, request: IdentityRestoreRequest): Promise<RestoreOutcome> {
    const folder = request.path.split("/")[1] ?? ""
    if (["Users", "Groups"].includes(folder)) throw new RestoreSafetyError("Use the separate directory review and batch executor.")
    const type = typeForFolder(folder)
    if (!type || type.restoreSafety !== "identity" || restoreCapability(type) === "none") return { success: false, path: request.path, action: "skipped", retryable: false, error: "This type remains backup-only." }
    const run = request.runId ? this.journal.load(tenant, request.runId) : undefined
    if (!run || run.source?.path !== request.path || (request.origin !== "repair" && run.source.fingerprint !== restoreFingerprint(request.snapshot)) || (request.origin !== "repair" && run.origin !== request.origin) || run.entries.length !== 1 || run.entries[0]!.step.folder !== folder || (request.origin !== "repair" && run.entries[0]!.step.sourceId !== request.snapshot.id)) return { success: false, path: request.path, retryable: false, error: "Preview this identity restore before continuing." }
    if (run.entries[0]!.step.operation === "update") await this.requireUpdate?.(tenant)
    const { actor, io } = await this.context(tenant, false, folder, run.entries[0]!.step.operation)
    let result = await executeGuardedRun(this.journal, { ...run, actor }, io)
    const pending = result.run.entries[0]!
    // A group add can re-enable enrollment even if its response was lost. Read back without resending.
    const startedOff = enrollmentPolicy(folder) && addsGroupsFromOff(pending.before, pending.step.desired)
    if (startedOff && pending.state === "uncertain" && run.entries[0]!.state !== "uncertain") {
      result = await executeGuardedRun(this.journal, result.run, io, undefined, true)
    }
    const entry = result.run.entries[0]!
    const warnings = [...(entry.step.enrollmentNotices ?? [])]
    if (result.run.referenceWarning) warnings.push(result.run.referenceWarning)
    return { success: result.status === "complete", path: request.path, policyId: entry.targetId, partial: result.status === "partial", retryable: false, error: entry.reason, guardedRunId: run.id, replacedReferences: result.run.replacedReferences, warnings }
  }
  /** Read-back only: history cannot resend a write, reset a step or mark it absent. */
  async reconcile(tenant: string, id: string): Promise<void> {
    const run = this.journal.load(tenant, id)
    if (!run) throw new RestoreSafetyError("This restore is unavailable.")
    const { actor, io } = await this.context(tenant, true, run.entries[0]?.step.folder, run.entries[0]?.step.operation)
    const readOnly = { ...io, write: async () => { throw new RestoreSafetyError("Resume pending steps from the reviewed restore flow.") } }
    // The runner's reconcile-only mode skips every step that has not already been sent.
    await executeGuardedRun(this.journal, { ...run, actor }, readOnly, undefined, true)
  }
}
