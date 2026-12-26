import { type UiKey, uiLocale, uiSource, uiText } from "@desktop/lib/i18n"
import type { ChangeSetRecord, DiffEntry, OperationResult } from "../../../main/features/change-sets/model"
import type { ChangeSetPreview, RollbackPreview } from "../../../main/features/change-sets/engine"

/** Shared renderer types and helpers for workflows that review and apply change sets. */

/** Types whose values, script and assignments are shown before the approval. */
export const REVIEWED_IN_FULL: ReadonlySet<string> = new Set(["PowerShellScripts", "ShellScripts", "Remediations", "FeatureUpdateProfiles"])

export type { ChangeSetRecord, ChangeSetPreview, DiffEntry, OperationResult, RollbackPreview }

/** A change set as a workflow route returns it. */
export type ChangeSet = ChangeSetRecord & { id: string; tenantId: string; createdAt: string; updatedAt: string; history?: Array<{ at: string; actor: string | null; reason: string }> }

/** The review and apply calls of one change set, supplied by the owning workflow's route. */
export interface ChangeSetActions {
  preview: () => Promise<ChangeSetPreview>
  approve: (input: { contentHash: string; targetFingerprint: string; reviewer: string; note: string }) => Promise<unknown>
  reject: (input: { reviewer: string; note: string }) => Promise<unknown>
  apply: (contentHash: string) => Promise<unknown>
  retry: (contentHash: string) => Promise<unknown>
  rollbackPreview: () => Promise<RollbackPreview>
  rollbackCreate: (acknowledged?: string) => Promise<{ changeSet: ChangeSet }>
}

// In review is pending, not a failure: amber like the other pending states.
export const STATUS_TONE: Record<ChangeSetRecord["status"], "neutral" | "coral" | "success" | "warning" | "danger"> = {
  "in-review": "warning",
  approved: "coral",
  rejected: "neutral",
  stale: "warning",
  applying: "warning",
  applied: "success",
  partial: "warning",
  failed: "danger",
  uncertain: "danger",
}

const STATUS_LABELS: Record<ChangeSetRecord["status"], UiKey> = {
  "in-review": uiSource("shared.inReview"),
  approved: uiSource("shared.approved"),
  rejected: uiSource("shared.rejectedInline"),
  stale: uiSource("shared.stale"),
  applying: uiSource("shared.applying"),
  applied: uiSource("common.applied"),
  partial: uiSource("common.partialInline"),
  failed: uiSource("common.failedInline"),
  uncertain: uiSource("common.uncertain"),
}

/** A change set status in words: "in review" instead of the stored "in-review". Shown with ui(). */
export function statusLabel(status: string): string | UiKey {
  return STATUS_LABELS[status as ChangeSetRecord["status"]] ?? status
}

export const ACTION_LABELS: Record<ChangeSetRecord["operations"][number]["action"], UiKey> = {
  create: uiSource("common.createInline"),
  update: uiSource("common.updateInline"),
  delete: uiSource("shared.delete"),
}

export const RESULT_LABELS: Record<OperationResult["status"], UiKey> = {
  approval: uiSource("shared.approval"),
  pending: uiSource("common.pending"),
  writing: uiSource("shared.writing"),
  verified: uiSource("common.verified"),
  failed: uiSource("common.failedInline"),
  uncertain: uiSource("common.uncertain"),
}

export const RESULT_TONE: Record<OperationResult["status"], "neutral" | "success" | "warning" | "danger"> = {
  approval: "warning",
  pending: "neutral",
  writing: "warning",
  verified: "success",
  failed: "danger",
  uncertain: "warning",
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return uiText("common.unknownInline")
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? uiText("common.unknownInline") : date.toLocaleString(uiLocale())
}
