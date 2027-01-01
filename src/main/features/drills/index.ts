import { executionMetadata, historyViewFor } from "../../api/execution-metadata"
import { randomUUID } from "node:crypto"
import type { RouteModule } from "../../api/host"
import { allows, PlanRequired, type Feature } from "../../../shared/plans"
import { isBackupName } from "../../../shared/intune/backup-names"
import type { Item } from "../../../shared/intune/registry"
import {
  DRILL_PREFIX,
  MAX_DRILL_ITEMS,
  carriesDrillPrefix,
  drillBackupBlocker,
  drillBackupState,
  comparableCopy,
  drillBlocker,
  drillSummary,
  drillType,
  liveName,
  pendingCopies,
  type DrillDifference,
  type DrillItem,
  type DrillRecord as DrillEvidence,
} from "../../../shared/intune/drill"
import { drillFileName, generateDrillPdf } from "../../../shared/intune/drill-pdf"
import { readLive, type GraphCall, type RestoreOutcome } from "../../../portal/lib/policies/graph-restore"
import { readProgress } from "../../../portal/lib/policies/restore-progress"
import { validPolicyPath } from "../../../portal/lib/policies/restore"
import { redactedChanges } from "../../../portal/app/api/detect-drifts/route"
import { graphMessage } from "../change-sets/graph"
import { redactText } from "../../../shared/compliance/export"
import { AuditEventType, AuditResult, AuditSeverity, type CreateAuditLogInput } from "../../../portal/lib/audit/types"
import type { FeatureDeps } from "../deps"
import { DOMAINS } from "../domains"
import type { Stored } from "../records"
import { featureRoute, FeatureError, type ActionContext, type Body } from "../route"

type DrillRecord = DrillEvidence & { historyView?: string }

/** Drills kept per tenant. Drills whose copies may still be in the tenant are always kept. */
export const MAX_DRILLS = 200
/** Differences stored per item; the rest are counted. */
export const MAX_DIFFERENCES = 25
const VALUE_LENGTH = 160
const PROGRESS_POLL_MS = 250

/** One drill or cleanup at a time per tenant, so two runs never interleave their writes. */
const busy = new Set<string>()

async function exclusive<T>(tenantIds: string[], run: () => Promise<T>): Promise<T> {
  const keys = [...new Set(tenantIds.map((id) => id.toLowerCase()))]
  if (keys.some((key) => busy.has(key))) throw new FeatureError("A recovery drill or its cleanup is already running for this tenant. Wait for it to finish.", 409)
  keys.forEach((key) => busy.add(key))
  try {
    return await run()
  } finally {
    keys.forEach((key) => busy.delete(key))
  }
}

async function json(response: Response, what: string): Promise<Record<string, unknown>> {
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (response.status === 402 && typeof body.upgrade === "string") throw new PlanRequired(body.upgrade as Feature)
  if (!response.ok) throw new FeatureError(`${what}: ${typeof body.error === "string" ? body.error : `status ${response.status}`}`, response.status >= 500 ? 502 : response.status)
  return body
}

/** The single other tenant a request names, or the tenant itself. */
function targetOf(context: ActionContext): string {
  if (context.targetTenants.length > 1) throw new FeatureError("A drill restores into one tenant.")
  return context.targetTenants[0] ?? context.tenantId
}

const short = (value: unknown): string => {
  const text = value === undefined ? "not set" : typeof value === "string" ? value : JSON.stringify(value)
  return text.length > VALUE_LENGTH ? `${text.slice(0, VALUE_LENGTH - 3)}...` : text
}

/** The setting level differences between a backup snapshot and its copy, secrets redacted as in change reports. */
export function copyDifferences(snapshot: Item, live: Item, folder: string, otherTenant: boolean): { differences: DrillDifference[]; more: number } {
  const type = drillType(`x/${folder}/x.json`)
  if (!type) return { differences: [], more: 0 }
  const { backup, copy } = comparableCopy(type, snapshot, live, otherTenant)
  const changes = redactedChanges(backup, copy)
  return {
    differences: changes.slice(0, MAX_DIFFERENCES).map((change) => ({ field: change.displayName ?? change.field, backup: short(change.oldValue), copy: short(change.newValue) })),
    more: Math.max(0, changes.length - MAX_DIFFERENCES),
  }
}

function listed(record: Stored<DrillRecord>) {
  return {
    id: record.id,
    status: record.status,
    startedAt: record.startedAt,
    backupId: record.backupId,
    backupTakenAt: record.backupTakenAt,
    sourceTenantId: record.sourceTenantId,
    targetTenantId: record.targetTenantId,
    restoreSeconds: record.restoreSeconds,
    verifySeconds: record.verifySeconds,
    totalSeconds: record.totalSeconds,
    operator: record.operator,
    error: record.error,
    summary: drillSummary(record),
  }
}

function view(record: Stored<DrillRecord>) {
  const { history: _history, ...plain } = record
  return { ...plain, summary: drillSummary(record) }
}

function visibleDrill(record: DrillRecord, tenantId: string) {
  const view = historyViewFor(tenantId)
  if (record.historyView !== undefined || view === undefined) return record.historyView === view
  // Drills saved before roles were enabled have no workload or redaction boundary.
  try {
    const parts: unknown = JSON.parse(view)
    return Array.isArray(parts) && parts.length === 3 && parts[1] === "full" && parts[2] === "full"
  } catch { return false }
}

function drillOf(deps: FeatureDeps, tenantId: string, body: Body): Stored<DrillRecord> {
  const id = body.drillId
  if (typeof id !== "string" || !id) throw new FeatureError("drillId is required")
  const record = deps.records.get<DrillRecord>(DOMAINS.recoveryDrills, tenantId, id)
  if (!record || !visibleDrill(record, tenantId)) throw new FeatureError("This drill was not found for this tenant.", 404)
  return record
}

const seconds = (from: number, to: number) => Math.round((to - from) / 100) / 10

interface Snapshot { path: string; folder: string; name: string; snapshot?: Item; blocker?: string; error?: string }

/** Reads the chosen backup items through the app's own preview route: names, snapshots and restore blockers. */
async function readItems(deps: FeatureDeps, tenantId: string, backupId: string, paths: string[]): Promise<Snapshot[]> {
  const preview = await json(await deps.api("/api/restore-preview", tenantId, { backupId, paths }), "The backup could not be read")
  const items = (Array.isArray(preview.items) ? preview.items : []) as Snapshot[]
  return paths.map((path) => items.find((item) => item?.path === path) ?? { path, folder: path.split("/")[1] ?? "", name: (path.split("/")[2] ?? "").replace(/\.json$/, ""), error: "The backup file could not be read." })
}

async function backupInfo(deps: FeatureDeps, tenantId: string, backupId: string): Promise<{ takenAt: string | null; warnings: boolean }> {
  const listing = await json(await deps.api("/api/list-backups", tenantId), "The backup list is unavailable")
  const backups = (Array.isArray(listing.backups) ? listing.backups : []) as Array<{ id?: unknown; timestamp?: unknown; status?: unknown }>
  const found = backups.find((backup) => backup.id === backupId)
  if (!found) throw new FeatureError("That backup was not found for this tenant.", 404)
  const blocker = drillBackupBlocker(found.status)
  if (blocker) throw new FeatureError(blocker)
  return { takenAt: typeof found.timestamp === "string" ? found.timestamp : null, warnings: drillBackupState(found.status) === "warnings" }
}

function parsePaths(body: Body, backupId: string): string[] {
  const paths = body.paths
  if (!Array.isArray(paths) || !paths.length) throw new FeatureError("Choose at least one item for the drill.")
  if (paths.length > MAX_DRILL_ITEMS) throw new FeatureError(`A drill restores at most ${MAX_DRILL_ITEMS} items.`)
  if (new Set(paths).size !== paths.length || !paths.every((path) => validPolicyPath(path, backupId))) throw new FeatureError("Choose unique items from the chosen backup.")
  for (const path of paths as string[]) {
    const blocker = drillBlocker(path.split("/")[1] ?? "")
    if (blocker) throw new FeatureError(blocker)
  }
  return paths as string[]
}

/**
 * Runs a drill: restores the items as unassigned "[Drill]" copies through the app's own restore
 * route (so every restore check, plan gate and audit event applies), stamps when each item
 * finished, reads every created copy back and compares it with its backup, and stores the record.
 */
export async function runDrill(context: ActionContext): Promise<Stored<DrillRecord>> {
  const { deps, tenantId, body, plan, actor } = context
  const backupId = body.backupId
  if (!isBackupName(backupId)) throw new FeatureError("Choose a backup.")
  const paths = parsePaths(body, backupId)
  const target = targetOf(context)
  const otherTenant = target !== tenantId
  const targetProfile = deps.tenant(target)
  if (!targetProfile) throw new FeatureError("The target tenant is not connected to this app.", 403)
  return exclusive([tenantId, target], async () => {
    const started = deps.now()
    // The record exists before anything is read or written, so every attempt leaves evidence.
    const items: DrillItem[] = paths.map((path) => {
      const type = drillType(path)!
      return {
        path, folder: type.folder, typeLabel: type.label, name: (path.split("/")[2] ?? "").replace(/\.json$/, ""),
        sourceId: null, newId: null, copyName: null, restoreOutcome: "skipped", restoreError: null, restoredAt: null,
        verifyOutcome: "notRestored", verifyError: null, differences: [], moreDifferences: 0,
        deleteOutcome: null, deleteMessage: null, deletedAt: null,
      }
    })
    const record = deps.records.create<DrillRecord>(DOMAINS.recoveryDrills, tenantId, {
      historyView: historyViewFor(tenantId), status: "running", error: null, startedAt: started.toISOString(),
      restoreStartedAt: null, restoreFinishedAt: null, verifyFinishedAt: null, finishedAt: null,
      restoreSeconds: null, restoreReportedSeconds: null, verifySeconds: null, totalSeconds: null,
      backupId, backupTakenAt: null, sourceTenantId: tenantId, targetTenantId: target,
      appVersion: deps.appVersion?.() ?? null, plan, operator: actor, prefix: DRILL_PREFIX, items,
    }, { actor, reason: "Recovery drill started" })
    const save = (change: Partial<DrillRecord>, reason: string) =>
      deps.records.update<DrillRecord>(DOMAINS.recoveryDrills, tenantId, record.id, (current) => ({ ...current, ...change }), { actor, reason })!

    try {
      const { takenAt: backupTakenAt, warnings: backupHadWarnings } = await backupInfo(deps, tenantId, backupId)
      const snapshots = await readItems(deps, tenantId, backupId, paths)
      for (const item of items) {
        const entry = snapshots.find((snapshot) => snapshot.path === item.path)
        if (entry?.name) item.name = entry.name
        item.sourceId = typeof entry?.snapshot?.id === "string" ? entry.snapshot.id : null
      }
      await executionMetadata.getStore()?.recheckAccess?.()
      save({ items, backupTakenAt, backupHadWarnings }, "Recovery drill backup read")

      const progressId = typeof body.progressId === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(body.progressId) ? body.progressId : randomUUID()
      const finishedAt = new Map<string, string>()
      const restoreStart = deps.now()
      // The restore route records each item in the shared progress as it finishes. Polling it gives
      // per item times, and every copy ID is stored within one poll of the route reporting it. A copy
      // created in the last poll before the app closes is still in the write journal and named [Drill].
      const poll = setInterval(() => {
        let found = false
        const progress = readProgress(progressId)
        // A copy counts from the moment Graph returns its ID; its finished result replaces this below.
        for (const created of progress?.created ?? []) {
          const item = items.find((entry) => entry.path === created.path)
          if (!item || item.newId) continue
          Object.assign(item, { newId: created.policyId, copyName: created.policyName ?? item.copyName, restoreOutcome: "partial", restoreError: "The copy was created, but its remaining restore steps had not finished." })
          found = true
        }
        for (const result of progress?.results ?? []) {
          if (finishedAt.has(result.path)) continue
          finishedAt.set(result.path, deps.now().toISOString())
          const item = items.find((entry) => entry.path === result.path)
          if (item) found = applyOutcome(item, result) || found
        }
        // A failed save must not become an uncaught timer error; the final save stores the IDs too.
        if (found) try { save({ items }, "Recovery drill copy created") } catch { /* retried by the next save */ }
      }, PROGRESS_POLL_MS)
      let answer: Record<string, unknown>
      try {
        answer = await json(await deps.api("/api/restore-backup", tenantId, {
          backupId, restoreType: "selective", selectedPolicies: paths.map((path) => ({ path })),
          mode: "copy", assignments: false, prefix: DRILL_PREFIX, progressId,
          ...(otherTenant ? { targetTenants: [{ tenantId: target, appId: targetProfile.clientId }] } : {}),
        }), "The restore did not run")
      } finally {
        clearInterval(poll)
      }
      const restoreEnd = deps.now()
      const details = (answer.details ?? {}) as { duration?: unknown; results?: unknown }
      const results = (Array.isArray(details.results) ? details.results : []) as RestoreOutcome[]
      for (const item of items) {
        const result = results.find((entry) => entry.path === item.path)
        item.restoredAt = finishedAt.get(item.path) ?? restoreEnd.toISOString()
        if (result) applyOutcome(item, result)
        else if (!item.newId) Object.assign(item, { restoreOutcome: "failed", restoreError: "The restore returned no result for this item." })
      }
      save({
        items, restoreStartedAt: restoreStart.toISOString(), restoreFinishedAt: restoreEnd.toISOString(),
        restoreSeconds: seconds(restoreStart.getTime(), restoreEnd.getTime()),
        restoreReportedSeconds: typeof details.duration === "number" ? details.duration : null,
      }, "Recovery drill restore finished")

      await executionMetadata.getStore()?.recheckAccess?.()
      const graph = await deps.graph(target)
      for (const item of items) {
        if (!item.newId) continue
        const snapshot = snapshots.find((entry) => entry.path === item.path)?.snapshot
        await verifyItem(graph, item, snapshot, otherTenant)
      }
      await executionMetadata.getStore()?.recheckAccess?.()
      const verifyEnd = deps.now()
      return save({
        items, status: "completed", verifyFinishedAt: verifyEnd.toISOString(), finishedAt: verifyEnd.toISOString(),
        verifySeconds: seconds(restoreEnd.getTime(), verifyEnd.getTime()),
        totalSeconds: seconds(restoreStart.getTime(), verifyEnd.getTime()),
      }, "Recovery drill finished")
    } catch (error) {
      const failed = save({ items, status: "failed", error: redactText(error instanceof Error ? error.message : String(error)), finishedAt: deps.now().toISOString() }, "Recovery drill failed")
      if (error instanceof PlanRequired) throw error
      await executionMetadata.getStore()?.recheckAccess?.()
      // A failed drill is evidence too, and may hold copies to delete: it is shown, not only reported.
      return failed
    } finally {
      deps.records.prune<DrillRecord>(DOMAINS.recoveryDrills, tenantId, MAX_DRILLS, (stored) => stored.status !== "running" && pendingCopies(stored.items).length === 0)
    }
  })
}

/**
 * Records what the restore did with one item. Any outcome that names an object ID means a copy
 * exists in the tenant: a partial result (a later step failed) or an approval after the create.
 * Returns whether a copy ID was newly recorded.
 */
function applyOutcome(item: DrillItem, result: RestoreOutcome): boolean {
  const known = !!item.newId
  const id = typeof result.policyId === "string" && result.policyId ? result.policyId : null
  if (id) {
    item.newId = id
    item.copyName = result.policyName ?? item.copyName
  }
  const error = result.error ? redactText(result.error) : null
  if (result.success && result.action === "created" && id) Object.assign(item, { restoreOutcome: "created", restoreError: null })
  else if (result.approval) Object.assign(item, { restoreOutcome: "approval", restoreError: id ? error : `${error ?? "Multi Admin Approval stopped the copy."} If the request is approved later, the copy is created outside this drill and is not deleted by it.` })
  else if (id) Object.assign(item, { restoreOutcome: "partial", restoreError: error ?? "The copy was created but a later step failed." })
  else Object.assign(item, { restoreOutcome: result.action === "skipped" ? "skipped" : "failed", restoreError: error ?? "The copy was not created." })
  return !known && !!item.newId
}

async function verifyItem(graph: GraphCall, item: DrillItem, snapshot: Item | undefined, otherTenant: boolean): Promise<void> {
  const type = drillType(item.path)!
  try {
    const live = await readLive(graph, type, item.newId!)
    if (!live) {
      item.verifyOutcome = "missing"
      item.verifyError = "The copy could not be found when it was read back."
      return
    }
    item.copyName = liveName(type, live) ?? item.copyName
    if (!snapshot) {
      item.verifyOutcome = "unreadable"
      item.verifyError = "The backup file could not be read for the comparison."
      return
    }
    const { differences, more } = copyDifferences(snapshot, live, type.folder, otherTenant)
    item.differences = differences
    item.moreDifferences = more
    item.verifyOutcome = differences.length ? "differs" : "match"
  } catch (error) {
    item.verifyOutcome = "unreadable"
    item.verifyError = redactText(`The copy could not be read back: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Deletes the copies a drill created, after an explicit confirmation that names the drill. Only
 * the object IDs stored in the drill record are touched, only in the tenant the drill wrote to,
 * and only while the object still carries the drill prefix: a copy someone renamed or adopted
 * is kept and reported.
 */
export async function deleteCopies(context: ActionContext): Promise<Stored<DrillRecord>> {
  const { deps, tenantId, body, actor } = context
  const record = drillOf(deps, tenantId, body)
  if (body.confirm !== record.id) throw new FeatureError("Confirm the deletion of this drill's copies first. Nothing was deleted.")
  if (record.status === "running" && busy.has(tenantId.toLowerCase())) throw new FeatureError("This drill is still running.", 409)
  const target = targetOf(context)
  if (target !== record.targetTenantId) throw new FeatureError("Name the tenant this drill restored into. Nothing was deleted.")

  return exclusive([tenantId, target], async () => {
    const items = structuredClone(record.items)
    let graph: GraphCall
    try {
      graph = await deps.graph(target, { journal: true })
    } catch {
      // Fails closed: without a usable license or sign-in for the tenant nothing is deleted.
      throw new FeatureError("TenuVault cannot sign in to the tenant this drill restored into, or the tenant has no active license, so nothing was deleted. Sign in again, or delete the copies listed in the drill's PDF log in Intune.", 403)
    }
    for (const item of pendingCopies(items)) {
      const stamp = () => deps.now().toISOString()
      const type = drillType(item.path)
      if (!type) {
        Object.assign(item, { deleteOutcome: "failed", deleteMessage: "This type is no longer part of recovery drills. Delete the copy in Intune.", deletedAt: null })
        continue
      }
      try {
        const live = await readLive(graph, type, item.newId!)
        if (!live) {
          Object.assign(item, { deleteOutcome: "gone", deleteMessage: "The copy no longer exists.", deletedAt: stamp() })
          continue
        }
        if (typeof live.id === "string" && live.id.toLowerCase() !== item.newId!.toLowerCase()) {
          Object.assign(item, { deleteOutcome: "skipped", deleteMessage: "The object read back under another ID, so it was kept.", deletedAt: null })
          continue
        }
        if (!carriesDrillPrefix(type, live)) {
          Object.assign(item, { deleteOutcome: "skipped", deleteMessage: `Kept: the object was renamed or changed and no longer starts with "${DRILL_PREFIX}".`, deletedAt: null })
          continue
        }
        const response = await graph("DELETE", `${type.path}/${encodeURIComponent(item.newId!)}`)
        if (response.status < 300) Object.assign(item, { deleteOutcome: "deleted", deleteMessage: null, deletedAt: stamp() })
        else if (response.approval) Object.assign(item, { deleteOutcome: "approval", deleteMessage: "Multi Admin Approval requires an approved request to delete this copy. Delete it in Intune.", deletedAt: null })
        else if (response.status === 404) Object.assign(item, { deleteOutcome: "gone", deleteMessage: "The copy no longer exists.", deletedAt: stamp() })
        else Object.assign(item, { deleteOutcome: "failed", deleteMessage: redactText(graphMessage(response.body, response.status)), deletedAt: null })
      } catch (error) {
        Object.assign(item, { deleteOutcome: "failed", deleteMessage: redactText(error instanceof Error ? error.message : String(error)), deletedAt: null })
      }
    }
    const updated = deps.records.update<DrillRecord>(DOMAINS.recoveryDrills, tenantId, record.id, (current) => ({ ...current, items }), { actor, reason: "Drill copies deleted" })!
    await auditCleanup(deps, target, actor, updated, pendingCopies(record.items).map((item) => item.path))
    return updated
  })
}

/**
 * One audit entry in the tenant the copies were deleted from, like the restore that created
 * them. A failed audit write is logged and the cleanup result stands.
 */
async function auditCleanup(deps: FeatureDeps, tenantId: string, actor: string | null, record: Stored<DrillRecord>, attempted: string[]): Promise<void> {
  if (!attempted.length) return
  try {
    const items = record.items.filter((item) => attempted.includes(item.path))
    const removed = items.filter((item) => item.deleteOutcome === "deleted" || item.deleteOutcome === "gone")
    const account = deps.actor(tenantId)
    const logEntry: CreateAuditLogInput = {
      eventType: AuditEventType.DRILL_COPIES_DELETED,
      action: "Delete recovery drill copies",
      resource: { type: "configuration", id: record.id, name: `Recovery drill ${record.startedAt}` },
      result: removed.length === items.length ? AuditResult.SUCCESS : removed.length ? AuditResult.PARTIAL : AuditResult.FAILURE,
      severity: removed.length === items.length ? AuditSeverity.INFO : AuditSeverity.WARNING,
      details: {
        source: "desktop-recovery-drill", link: "/portal/backup?tab=drill", recordId: record.id,
        sourceTenantId: record.sourceTenantId, deleted: removed.length, kept: items.length - removed.length,
        copies: items.map((item) => `${item.newId}:${item.deleteOutcome ?? "pending"}`).join(", "),
      },
    }
    const logged = await deps.api("/api/audit/log", tenantId, {
      user: { id: account?.id ?? "unknown", email: account?.id ?? "unknown", name: account?.name ?? actor ?? "Unknown user" },
      logEntry,
    })
    if (!logged.ok) throw new Error(`Audit write failed (${logged.status})`)
  } catch {
    console.error("[audit] Failed to record the deletion of drill copies")
  }
}

/** /api/recovery-drill: guided recovery drills with a timed restore, a comparison and a PDF log. */
export function routes(deps: FeatureDeps): Record<string, RouteModule> {
  return featureRoute("/api/recovery-drill", deps, {
    // Reads: stored drill evidence stays readable and exportable after a downgrade.
    "get-status": ({ tenantId, plan }) => ({
      licensed: allows(plan, "recoveryDrill"),
      otherTenants: allows(plan, "bulkActions"),
      prefix: DRILL_PREFIX,
      maxItems: MAX_DRILL_ITEMS,
      drills: deps.records.list<DrillRecord>(DOMAINS.recoveryDrills, tenantId).filter(row => visibleDrill(row, tenantId)).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(listed),
    }),
    "get-drill": ({ tenantId, body }) => ({ drill: view(drillOf(deps, tenantId, body)) }),
    "get-pdf": async ({ tenantId, body }) => {
      const record = drillOf(deps, tenantId, body)
      const pdf = generateDrillPdf(record, {
        exportedAt: deps.now().toISOString(),
        sourceName: deps.tenant(record.sourceTenantId)?.name,
        targetName: deps.tenant(record.targetTenantId)?.name,
      }, await deps.pdfBranding?.(tenantId))
      return { fileName: `${drillFileName(record)}.pdf`, data: Buffer.from(pdf).toString("base64"), encoding: "base64" }
    },
    run: async (context) => ({ drill: view(await runDrill(context)) }),
    "delete-copies": async (context) => ({ drill: view(await deleteCopies(context)) }),
  })
}

/**
 * A drill still marked running when the app starts was interrupted (the app closed or crashed).
 * It is closed as failed, so its recorded copies can be deleted and it no longer shows as running.
 */
export function recoverInterrupted(deps: FeatureDeps): number {
  let closed = 0
  for (const tenantId of deps.tenants()) {
    // A drill running in this process right now is never closed.
    if (busy.has(tenantId.toLowerCase())) continue
    for (const record of deps.records.current<DrillRecord>(DOMAINS.recoveryDrills, tenantId, (entry) => entry.status === "running")) {
      deps.records.update<DrillRecord>(DOMAINS.recoveryDrills, tenantId, record.id, (current) => current.status !== "running" ? current : ({
        ...current, status: "failed", finishedAt: current.finishedAt ?? deps.now().toISOString(),
        error: "The app closed before the drill finished. Copies recorded before that can be deleted.",
      }), { actor: null, reason: "Interrupted recovery drill closed" })
      closed++
    }
  }
  return closed
}

export function start(deps: FeatureDeps): () => void {
  try {
    recoverInterrupted(deps)
  } catch {
    // Records stay as they are; the next start tries again.
  }
  return () => undefined
}
