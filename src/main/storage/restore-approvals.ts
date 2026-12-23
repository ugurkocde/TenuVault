import type { KeyValueStore } from "./secure-store"
import type { Item, Step } from "../../shared/intune/registry"

export interface ApprovalStep { sourceId?: string; method: Step["method"]; path: string; body?: string; kind: Step["kind"] }

/**
 * Ties an approval request to the OpenIntuneBaseline run that started it, so the run's undo record
 * is updated when the change is completed after approval (see onApprovalSettled).
 */
export interface OibApprovalLink {
  runId: string
  /** Names the run's approvals entry; kept when a later step of the same change needs approval again. */
  key: string
  action: "create" | "update" | "assign" | "undo-remove" | "undo-restore" | "undo-reassign"
  /** The run kind; completion is gated like the action that started it. */
  kind: "deploy" | "fix" | "assign" | "undo"
  /** Creates an unassigned copy from a paid update or drift fix. */
  fromExistingPolicy?: boolean
  unassignedCopyOf?: { id: string; name: string }
  name: string
  folder: string
  /** What the run records once the change is applied (an update's previous version, an assignment change's lists). */
  entry?: unknown
}
export interface RestoreApproval {
  id: string
  tenantId: string
  requesterId: string
  requesterName?: string
  continuationPending?: boolean
  /** A finished approval step can still have failed or pending follow-up writes. */
  continuationIncomplete?: boolean
  completedOutside?: boolean
  origin: "restore" | "oib"
  oib?: OibApprovalLink
  operationId?: string
  auditPlanned?: import("../../portal/lib/audit/types").AuditChange[]
  auditApprover?: import("../../portal/lib/audit/types").AuditApproval
  backupPath: string
  snapshotId?: string
  repairScope?: string
  label: string
  folder: string
  operation: "create" | "update" | "assign" | "delete"
  step: ApprovalStep
  remaining: ApprovalStep[]
  objectId?: string
  fingerprint?: string
  submittedAt: string
  expiresAt?: string
  status: string
  approverNote?: string
  justification: string
  stepNumber: number
  totalSteps: number
  action: "created" | "updated"
  source: Item
  assignments: boolean
  mode: "copy" | "replace"
}

/** What a completed request reports to the workflow that started it. */
export interface ApprovalCompletion { success: boolean; policyId?: string; partial?: boolean; approvalId?: string; warnings?: string[]; error?: string }
interface ApprovalListener {
  /** The approved change was written (and its remaining steps run, or paused for approval again). */
  completed?(record: RestoreApproval, outcome: ApprovalCompletion): void
  /** Intune applied the requested step outside TenuVault, without running any follow-up steps. */
  completedOutside?(record: RestoreApproval): void
  /** The request ended without the change: rejected, withdrawn, expired or dismissed. */
  closed?(record: RestoreApproval): void
  /** The request was sent to Intune and now waits for a second admin. */
  submitted?(record: RestoreApproval): void
}
const listeners: ApprovalListener[] = []
/** Registers a workflow's handler for requests it started; listener errors never change the request. */
export function onApprovalSettled(listener: ApprovalListener): void { listeners.push(listener) }
export function approvalCompleted(record: RestoreApproval, outcome: ApprovalCompletion): void {
  for (const listener of listeners) try { listener.completed?.(record, outcome) } catch (error) { console.error("[approvals] completion handler failed", error) }
}
export function approvalCompletionWarning(record: RestoreApproval): string | undefined {
  if (!record.oib || !record.completedOutside) return undefined
  const remaining = record.stepNumber < record.totalSteps ? " TenuVault did not run the remaining steps." : ""
  return `This change was completed in the Intune admin center. TenuVault did not record this step for Undo.${remaining} Check the policy in Intune.`
}
function approvalClosed(record: RestoreApproval): void {
  for (const listener of listeners) try { listener.closed?.(record) } catch (error) { console.error("[approvals] close handler failed", error) }
}
function approvalSubmitted(record: RestoreApproval): void {
  for (const listener of listeners) try { listener.submitted?.(record) } catch (error) { console.error("[approvals] submit handler failed", error) }
}
const CLOSED = ["rejected", "cancelled", "expired"]

let store: KeyValueStore | undefined
const KEY = "restore.approvals"
export function setRestoreApprovalStore(value: KeyValueStore): void { store = value }
export function restoreApprovals(tenantId: string): RestoreApproval[] {
  return all().filter(entry => entry.tenantId.toLowerCase() === tenantId.toLowerCase())
}
function all(): RestoreApproval[] {
  if (!store) throw new Error("Approval storage is unavailable")
  const raw = store.get(KEY)
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { parsed = null }
  if (Array.isArray(parsed)) return parsed as RestoreApproval[]
  store.set(`${KEY}.unreadable.${Date.now()}`, raw)
  store.delete(KEY)
  return []
}
export function saveRestoreApproval(record: RestoreApproval): void {
  const original = all()
  let entries = original.filter(entry => !terminal(entry) || Date.parse(entry.submittedAt) >= Date.now() - 30 * 86400000)
  const index = entries.findIndex(entry => entry.tenantId.toLowerCase() === record.tenantId.toLowerCase() && (entry.id === record.id || (entry.status === "justification-required" && record.status === "justification-required" && entry.step.method === record.step.method && entry.step.path === record.step.path && entry.step.body === record.step.body)))
  const previous = index < 0 ? undefined : entries[index]
  if (index < 0) entries.push(record)
  else entries[index] = record
  // A finished request is never sent again, so it keeps only what the list shows, not request bodies that may hold secrets.
  entries = entries.map(entry => terminal(entry) && (entry.step.body !== undefined || entry.remaining.length || Object.keys(entry.source).length || entry.oib?.entry !== undefined) ? { ...entry, source: {}, step: { ...entry.step, body: undefined }, remaining: [], ...(entry.oib ? { oib: { ...entry.oib, entry: undefined } } : {}) } : entry)
  while (entries.length > 200) {
    const oldest = entries.filter(terminal).sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))[0]
    if (!oldest) throw new Error("Approval storage is full. Dismiss finished requests before submitting more.")
    entries = entries.filter(entry => entry !== oldest)
  }
  if (JSON.stringify(original) !== JSON.stringify(entries)) store!.set(KEY, JSON.stringify(entries))
  if (record.oib && record.completedOutside && record.status === "completed" && previous?.status !== "completed") {
    for (const listener of listeners) try { listener.completedOutside?.(record) } catch (error) { console.error("[approvals] external completion handler failed", error) }
  }
  if (CLOSED.includes(record.status) && !record.continuationPending && previous?.status !== record.status) approvalClosed(record)
  if (record.status === "needsApproval" && previous?.status !== "needsApproval") approvalSubmitted(record)
  // A draft replaced by an identical one from another run no longer belongs to the first run.
  if (previous && previous.id !== record.id && previous.oib && previous.oib.key !== record.oib?.key) approvalClosed(previous)
}
function terminal(record: RestoreApproval): boolean { return !record.continuationPending && ["completed", "rejected", "cancelled", "expired"].includes(record.status) }
/** `closed` reports the removed request as ended to the workflow that started it. */
export function removeRestoreApproval(tenantId: string, id: string, closed = false): void {
  const removed = all().find(entry => entry.id === id && entry.tenantId.toLowerCase() === tenantId.toLowerCase())
  store!.set(KEY, JSON.stringify(all().filter(entry => entry !== removed && !(entry.id === id && entry.tenantId.toLowerCase() === tenantId.toLowerCase()))))
  if (closed && removed) approvalClosed(removed)
}
export function dismissRestoreApproval(tenantId: string, id: string): void {
  const record = restoreApprovals(tenantId).find(entry => entry.id === id)
  if (!record || !["justification-required", "stale", "rejected", "cancelled", "expired", "completed"].includes(record.status)) throw new Error("Only finished requests can be dismissed")
  store!.set(KEY, JSON.stringify(all().filter(entry => entry !== record && !(entry.id === id && entry.tenantId.toLowerCase() === tenantId.toLowerCase()))))
  // A completed request already reported its result; a dismissed draft or stale request never will.
  if (record.status !== "completed") approvalClosed(record)
}
