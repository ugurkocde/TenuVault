import { type UiKey, uiKnown, uiLanguage, uiSource, uiText } from "@desktop/lib/i18n"
import { adminCenterLink, adminCenterListLink, inTenant } from "../../../shared/intune/admin-links"
import type { Item } from "../../../shared/intune/registry"
import { assignmentText } from "../../lib/assignment-text"
import type { ChangeSet, DiffEntry } from "../shared/change-set"
import { copyMessage } from "../../../shared/sync-wording"
import type { SyncBackup, SyncPreview, SyncStatusEntry, SyncTarget } from "./api"

/**
 * The Copy to Tenants screens' rules as pure functions: the status chip of a source policy, what the review
 * shows per policy and whether a target can be approved, the state of each target in the result
 * flowchart (always read from its stored change set), and the geometry of the flowchart links.
 */

export type Tone = "neutral" | "success" | "warning" | "danger" | "coral"

/** Stable key of a source policy, as the engine keys its links. */
export const policyKey = (folder: string, sourceId: string) => `${folder}:${sourceId.toLowerCase()}`

/** Two letters for a tenant's round badge. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? "?").slice(0, 2)
  return letters.toUpperCase()
}

/**
 * The status chip of one source policy from /api/sync status, over every target it is linked
 * in. Not linked anywhere: not copied yet. Otherwise the state that needs attention first. A
 * target whose status could not be read (`unread`) leaves the policy's state there unknown.
 */
export function policyStatus(links: Array<{ tenantName: string; entry: SyncStatusEntry }>, unread: Array<{ tenantName: string; error: string }> = [], sourceName = uiText("sync.theSource")): { label: string; tone: Tone; title?: string } {
  if (!links.length && !unread.length) return { label: uiText("sync.notCopiedYet"), tone: "neutral" }
  const title = [...links.map(({ tenantName, entry }) => `${tenantName}: ${uiText(STATE_WORDS[entry.state])}${entry.changedIn ? ` (${uiText(CHANGED_WORDS[entry.changedIn])})` : ""}${entry.error ? `. ${uiKnown(entry.error)}` : ""}`), ...unread.map(({ tenantName, error }) => `${tenantName}: ${uiKnown(error)}`)].join("\n")
  if (links.some(({ entry }) => entry.state === "missing-in-target")) return { label: uiText("sync.missingInTarget"), tone: "warning", title }
  const changed = links.filter(({ entry }) => entry.state === "changed")
  if (changed.length) return { label: changedLabel(changed, sourceName), tone: "warning", title }
  if (unread.length || links.some(({ entry }) => entry.state !== "in-sync")) return { label: uiText("common.unknown"), tone: "neutral", title }
  return { label: links.length === 1 ? uiText("sync.upToDateInTenant", { tenantName: links[0]!.tenantName }) : uiText("sync.upToDateInLinks", { linksCount: links.length }), tone: "success", title }
}

const CHANGED_WORDS: Record<NonNullable<SyncStatusEntry["changedIn"]>, UiKey> = { source: uiSource("sync.editedInTheSource"), target: uiSource("sync.editedInThisTenant"), both: uiSource("sync.editedOnBothSides") }

/**
 * Where a changed policy was edited since its last sync, from the status's `changedIn`: the
 * source, one target by name, several targets, or both sides. Without it, only that it changed.
 */
function changedLabel(changed: Array<{ tenantName: string; entry: SyncStatusEntry }>, sourceName: string): string {
  const sides = changed.map(({ entry }) => entry.changedIn)
  if (sides.some((side) => side === null)) return uiText("sync.changedSinceLastCopy")
  const inSource = sides.some((side) => side === "source" || side === "both")
  const inTargets = changed.filter(({ entry }) => entry.changedIn === "target" || entry.changedIn === "both")
  if (inSource && inTargets.length) return uiText("sync.changedInBoth")
  if (inSource) return uiText("sync.changedInSourceName", { sourceName })
  return inTargets.length === 1 ? uiText("sync.changedInTenantName", { tenantName: inTargets[0]!.tenantName }) : uiText("sync.changedInInTargetsCount", { inTargetsCount: inTargets.length })
}

const STATE_WORDS: Record<SyncStatusEntry["state"], UiKey> = {
  "in-sync": uiSource("sync.upToDate"),
  changed: uiSource("sync.changedSinceTheLastCopy"),
  "missing-in-target": uiSource("sync.theCopiedPolicyIsMissing"),
  "missing-in-source": uiSource("sync.theSourcePolicyIsMissing"),
  unknown: uiSource("common.unknownInline"),
}

// ---------------------------------------------------------------------------------------------
// Review

export interface ReviewRow {
  key: string
  name: string
  kind: "create" | "update" | "same" | "skip" | "blocked"
  notes: Array<{ tone: "danger" | "warning" | "neutral"; message: string }>
  /** What the copy does to the assignments; absent when it leaves them alone. `current` is null when they could not be read. */
  assignments?: { current: string[] | null; proposed: string[]; same: boolean }
  /** What a copy of a script, remediation or feature update writes, to read before the approval. */
  changes?: { entries: DiffEntry[]; truncated: boolean }
}

const SHOWS_CHANGES = new Set(["PowerShellScripts", "ShellScripts", "Remediations", "FeatureUpdateProfiles"])

export const ROW_LABEL: Record<ReviewRow["kind"], { label: UiKey; tone: Tone }> = {
  create: { label: uiSource("common.create"), tone: "coral" },
  update: { label: uiSource("common.update"), tone: "warning" },
  same: { label: uiSource("common.noChange"), tone: "neutral" },
  skip: { label: uiSource("sync.skipAlreadyUpToDate"), tone: "success" },
  blocked: { label: uiSource("common.blocked"), tone: "danger" },
}

/**
 * Per selected policy of one target: create, update, no change (an update whose live difference
 * and assignments are the same), blocked, or skipped because the plan found it already in sync, with every finding
 * of the plan and every blocker and warning of the live preview under it.
 */
export function reviewRows(target: SyncTarget, preview: SyncPreview | null): ReviewRow[] {
  const skipped: ReviewRow[] = (target.skipped ?? []).map((item) => ({ key: policyKey(item.folder, item.sourceId), name: item.sourceName, kind: "skip", notes: [] }))
  const promotion = target.promotion
  if (!promotion) return skipped
  return [...promotion.items.map((item): ReviewRow => {
    const operation = target.changeSet?.operations.find((entry) => entry.folder === item.folder && entry.source?.objectId?.toLowerCase() === item.sourceId.toLowerCase())
    const live = operation ? preview?.changeSet.operations.find((entry) => entry.key === operation.key) : undefined
    const unchanged = live && !live.diff.length && !live.diffTruncated && (!operation?.setsAssignments || live.assignments?.same)
    const kind: ReviewRow["kind"] = item.blocked ? "blocked" : item.action === "create" ? "create" : unchanged ? "same" : "update"
    // The live preview names objects of the same name with the current count; the plan's
    // display-name finding says the same, so it is shown once, from the preview.
    const liveSameName = (live?.warnings ?? []).some((message) => SAME_NAME.test(message))
    const notes: ReviewRow["notes"] = [
      ...item.findings.filter((finding) => !(liveSameName && finding.code === "display-name-only" && finding.severity === "warning")).map((finding) => ({ tone: finding.severity === "blocking" ? "danger" as const : finding.severity === "warning" ? "warning" as const : "neutral" as const, message: copyMessage(finding.message) })),
      ...(live?.blockers ?? []).map((message) => ({ tone: "danger" as const, message: copyMessage(message) })),
      ...(live?.warnings ?? []).map((message) => ({ tone: "warning" as const, message: copyMessage(message) })),
    ]
    const names = preview?.assignmentNames ?? {}
    const inWords = (list: Item[]) => list.map((assignment) => assignmentText(assignment, names, names))
    const assignments = !item.blocked && live?.assignments
      ? { current: live.assignments.current && inWords(live.assignments.current), proposed: inWords(live.assignments.proposed), same: live.assignments.same }
      : undefined
    const changes = !item.blocked && live?.diff.length && SHOWS_CHANGES.has(item.folder) ? { entries: live.diff, truncated: live.diffTruncated } : undefined
    return { key: policyKey(item.folder, item.sourceId), name: item.sourceName, kind, notes, ...(assignments ? { assignments } : {}), ...(changes ? { changes } : {}) }
  }), ...skipped]
}

/** The preview's warning about objects of the same name that a create adds to. */
const SAME_NAME = /already exist; this creates another one\.$/

/** Every selected policy of the target is in sync there, so its plan has nothing to write. */
export const allInSync = (target: SyncTarget) => !target.error && !target.promotion && !!target.skipped?.length

/** Whether any selected policy of the run holds secrets the admin has to acknowledge. */
export function needsSecretAck(targets: SyncTarget[]): boolean {
  return targets.some((target) => target.promotion?.items.some((item) => item.findings.some((finding) => finding.code === "secret-values")))
}

export interface ReviewState { preview: SyncPreview | null; error: string | null }

/**
 * Whether a target can be approved with the chosen backup, or why it is left out. A target
 * without backup storage cannot back up, so with "back up now" it is left out, as an OIB
 * deployment to a further tenant without storage is.
 */
export function readiness(target: SyncTarget, review: ReviewState | undefined, backup: SyncBackup, hasStorage: boolean): { state: "ready" | "checking" | "excluded" | "in-sync"; reason: string | null } {
  if (target.error) return { state: "excluded", reason: target.error }
  if (allInSync(target)) return { state: "in-sync", reason: null }
  if (!target.promotion) return { state: "excluded", reason: uiText("sync.thisTenantCouldNotBe") }
  if (target.promotion.status === "blocked" || !target.changeSet) return { state: "excluded", reason: uiText("sync.blockedByTheFindingsBelow") }
  if (!review) return { state: "checking", reason: null }
  if (review.error) return { state: "excluded", reason: review.error }
  if (!review.preview) return { state: "checking", reason: null }
  if (review.preview.changeSet.blockers.length) return { state: "excluded", reason: review.preview.changeSet.blockers.map((blocker) => uiKnown(blocker)).join(" ") }
  if (backup === "new" && !hasStorage) return { state: "excluded", reason: uiText("sync.thisTenantHasNoBackup") }
  return { state: "ready", reason: null }
}

// ---------------------------------------------------------------------------------------------
// Result

export type TargetPhase = "excluded" | "waiting" | "writing" | "verified" | "partial" | "failed" | "in-sync"

const verifiedCount = (changeSet: ChangeSet) => changeSet.operations.filter((operation) => changeSet.results[operation.key]?.status === "verified").length

/**
 * The flowchart state of one target, from its stored change set. `active` is true while this
 * screen's approve or apply request for it is running; `error` is the message of a request of
 * this screen that failed.
 */
export function targetPhase(target: SyncTarget, active: boolean, error: string | null): TargetPhase {
  const changeSet = target.changeSet
  if (active) return "writing"
  if (allInSync(target)) return "in-sync"
  if (!changeSet) return error ? "failed" : "excluded"
  switch (changeSet.status) {
    case "applying": return "writing"
    case "applied": return "verified"
    case "partial":
    case "uncertain": return "partial"
    case "failed": return verifiedCount(changeSet) ? "partial" : "failed"
    // Approved but not applied: an apply was refused before it started, or never sent.
    case "approved": return "failed"
    default: return error ? "failed" : "excluded"
  }
}

/** Verified and planned operations of a target, for its progress bar. */
/**
 * Whether anything may have been written to the target: an operation was verified, or its write
 * was sent and the outcome is not known (uncertain or still writing). Rollback availability
 * depends on this, not on verified writes only.
 */
export function mayHaveWritten(target: SyncTarget): boolean {
  const changeSet = target.changeSet
  return !!changeSet && changeSet.operations.some((operation) => {
    const status = changeSet.results[operation.key]?.status
    return status === "verified" || status === "uncertain" || status === "writing"
  })
}

export function progress(target: SyncTarget): { done: number; total: number } {
  const changeSet = target.changeSet
  return changeSet ? { done: verifiedCount(changeSet), total: changeSet.operations.length } : { done: 0, total: 0 }
}

/**
 * The backup choice a target is bound to: the one it was approved with, else (for targets
 * approved before that was stored) the one its change set's first claimed apply stored, else what
 * its pre-change capture shows, else "new" once an apply was claimed, or null before approval.
 */
export function backupOf(target: SyncTarget): SyncBackup | null {
  if (target.promotion?.sync?.backup) return target.promotion.sync.backup
  const changeSet = target.changeSet
  if (!changeSet) return null
  if (changeSet.backupChoice) return changeSet.backupChoice
  if (changeSet.preChange) return changeSet.preChange.backupFolder === null ? "none" : "new"
  return changeSet.attempts > 0 ? "new" : null
}

/** Operations that failed or whose outcome is unconfirmed, with the engine's message. */
export function failedItems(changeSet: ChangeSet | null): Array<{ name: string; message: string }> {
  if (!changeSet) return []
  return changeSet.operations.flatMap((operation) => {
    const result = changeSet.results[operation.key]
    if (result?.status !== "failed" && result?.status !== "uncertain") return []
    return [{ name: operation.name, message: result.message ?? (result.status === "uncertain" ? uiText("sync.theOutcomeCouldNotBe") : uiText("sync.theWriteFailed")) }]
  })
}

/** Why a target that was not synced was left out, from its stored records alone. */
export function excludedReason(target: SyncTarget): string {
  if (target.error) return target.error
  if (!target.promotion || target.promotion.status === "blocked" || !target.changeSet) return uiText("sync.blockedByFindingsInThe")
  if (target.changeSet.status === "stale") return uiText("sync.theReviewIsOutOf")
  if (target.changeSet.status === "rejected") return uiText("sync.rejectedInTheReview")
  return uiText("sync.reviewedButNotApproved")
}

/**
 * Where "Open Intune" goes for a target: the policy's own page when the sync wrote one policy
 * and the page needs nothing TenuVault does not know, otherwise the list of its policy type.
 * Opened in the target tenant. `platforms` are the source policies' platforms by source ID,
 * which the Settings Catalog page needs; without them that type opens its list.
 */
export function intuneLink(target: SyncTarget, platforms: Record<string, string | null> = {}): { url: string; exact: boolean } | null {
  const changeSet = target.changeSet
  if (!changeSet?.operations.length) return null
  const written = changeSet.operations.flatMap((operation) => {
    const id = changeSet.results[operation.key]?.status === "verified" ? changeSet.results[operation.key]!.objectId ?? operation.targetId : null
    return id ? [{ operation, id }] : []
  })
  const only = written.length === 1 ? written[0]! : null
  const platform = only?.operation.source?.objectId ? platforms[only.operation.source.objectId.toLowerCase()] : undefined
  const exact = only && (only.operation.folder !== "ConfigurationPolicies" || platform) ? adminCenterLink(only.operation.folder, only.id, { displayName: only.operation.name, ...(platform ? { platforms: platform } : {}) }) : undefined
  const link = exact ?? adminCenterListLink((only?.operation ?? changeSet.operations[0]!).folder)
  return link ? { url: inTenant(link.url, target.targetTenantId), exact: link.exact } : null
}

/** A cubic link from (x1, y1) to (x2, y2) that leaves and arrives horizontally, and its midpoint. */
export function linkPath(x1: number, y1: number, x2: number, y2: number): { d: string; mid: { x: number; y: number } } {
  const dx = (x2 - x1) / 2
  // At t = 0.5 this curve passes through the middle of its end points.
  return { d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`, mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 } }
}

// ---------------------------------------------------------------------------------------------
// Progress, outcome and recent runs

export interface ApplyStage {
  /** 0 approve, 1 back up or save the current versions, 2 write and verify. */
  step: 0 | 1 | 2
  /** What the target does now, for its node and its accessible name. */
  label: string
  /** The three stages, named for this target's backup choice. */
  steps: [string, string, string]
  /** Operations verified so far, and how many there are. */
  verified: number
  total: number
}

/**
 * The stage a writing target is at, read from its stored change set and target record, never
 * from a timer: approving while the change set is still in review; then the pre-change backup
 * (or, without a backup, saving the current versions) until the pre-change capture is stored;
 * then writing and verifying. Writing and verifying are one stage: an operation is stored as
 * writing before its write is sent and nothing marks the step between write and read-back, so
 * only verified results count as done. A failed result, also one an earlier attempt left before
 * a retry, counts as nothing. Null for a target that is not writing.
 */
export function applyStage(target: SyncTarget, active: boolean): ApplyStage | null {
  const changeSet = target.changeSet
  if (!changeSet || !(active || changeSet.status === "applying")) return null
  const skip = backupOf(target) === "none"
  const steps: ApplyStage["steps"] = [uiText("common.approve"), skip ? uiText("common.save") : uiText("sync.backUp"), uiText("sync.writeAndVerify")]
  const total = changeSet.operations.length
  const verified = verifiedCount(changeSet)
  if (changeSet.status === "in-review") return { step: 0, label: uiText("sync.approving"), steps, verified, total }
  if (!changeSet.preChange) return { step: 1, label: skip ? uiText("sync.savingCurrentVersions") : uiText("sync.backingUp"), steps, verified, total }
  return { step: 2, label: uiText("sync.writingAndVerifyingVerifiedOf", { verified, total }), steps, verified, total }
}

/** What a target's sync did per operation: created and updated (verified), skipped as in sync, failed or unconfirmed. */
export function outcomeCounts(target: SyncTarget): { created: number; updated: number; skipped: number; failed: number } {
  const changeSet = target.changeSet
  const counts = { created: 0, updated: 0, skipped: target.skipped?.length ?? 0, failed: 0 }
  for (const operation of changeSet?.operations ?? []) {
    const status = changeSet!.results[operation.key]?.status
    if (status === "verified") counts[operation.action === "create" ? "created" : "updated"]++
    else if (status === "failed" || status === "uncertain") counts.failed++
  }
  return counts
}

/** A target planned for review: its change set is still in review. */
export const awaitingReview = (target: SyncTarget) => target.changeSet?.status === "in-review"

/**
 * Whether a run can be discarded, as the main process decides it: no target was ever approved
 * or applied (no stored backup choice, approval or claimed apply).
 */
export function discardable(targets: SyncTarget[]): boolean {
  return targets.every((target) => {
    const changeSet = target.changeSet
    if (target.promotion?.sync?.backup) return false
    return !changeSet || (changeSet.review?.decision !== "approved" && changeSet.attempts === 0 && ["in-review", "rejected", "stale"].includes(changeSet.status))
  })
}

export type RunOutcome = "applied" | "partial" | "failed" | "applying" | "rolled-back" | "not-applied" | "in-sync"

/** The outcome of a listed run; runs listed before outcomes were stored fall back to `applied` and `inSync`. */
export function runOutcome(run: { outcome?: RunOutcome; applied?: boolean; inSync?: boolean }): RunOutcome {
  return run.outcome ?? (run.inSync ? "in-sync" : run.applied ? "applied" : "not-applied")
}

export const OUTCOME_CHIP: Record<RunOutcome, { label: UiKey; tone: Tone }> = {
  applied: { label: uiSource("sync.applied"), tone: "success" },
  partial: { label: uiSource("sync.partlyApplied"), tone: "warning" },
  failed: { label: uiSource("common.failed"), tone: "danger" },
  applying: { label: uiSource("common.copying"), tone: "coral" },
  "rolled-back": { label: uiSource("sync.rolledBack"), tone: "neutral" },
  "not-applied": { label: uiSource("sync.notApplied"), tone: "warning" },
  "in-sync": { label: uiSource("sync.alreadyUpToDate"), tone: "success" },
}

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [["minute", 60], ["hour", 60], ["day", 24], ["week", 7], ["month", 4.35], ["year", 12]]

/** "2 hours ago", "yesterday", "just now": how long ago an ISO time was. */
export function relativeTime(iso: string, now = Date.now()): string {
  let value = (Date.parse(iso) - now) / 60_000
  if (!Number.isFinite(value)) return ""
  if (Math.abs(value) < 1) return uiText("common.justNowInline")
  const format = new Intl.RelativeTimeFormat(uiLanguage(), { numeric: "auto" })
  for (let index = 0; index < UNITS.length; index++) {
    const [unit] = UNITS[index]!
    const next = UNITS[index + 1]
    if (!next || Math.abs(Math.round(value)) < next[1]) return format.format(Math.round(value), unit)
    value /= next[1]
  }
  return ""
}
