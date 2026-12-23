import { comparableSnapshot } from "../../../shared/intune/compare"
import { typeForFolder } from "../../../shared/intune/registry"
import { isGraphId } from "../../../shared/security"
import type { ListedRecord } from "../contracts"
import type { FeatureDeps } from "../deps"
import { DOMAINS } from "../domains"
import type { Stored } from "../records"
import { FeatureError } from "../route"
import { applyChangeSet, approveChangeSet, createChangeSet, getChangeSet, previewChangeSet, type ApplyInput, type ChangeSetPreview, type OperationInput } from "../change-sets/engine"
import { createListingMemo, readCurrent } from "../change-sets/graph"
import { hashOf, sanitizeSnapshot, type ChangeSetRecord } from "../change-sets/model"
import type { DependencyFinding, Mapping, ReferenceResolution, TargetReads } from "./mapping"
import { assignmentNames, resolveTarget, staleTargets } from "./targets"

/**
 * Dev to Prod promotion (#145): a deliberate, one-way, administrator-started copy of selected
 * policies from a source tenant into a destination tenant. Supported types are Settings
 * Catalog policies, compliance policies, endpoint security policies and device
 * configuration profiles (see PROMOTION_FOLDERS).
 *
 * Planning resolves every tenant-specific reference of each policy against the destination
 * through confirmed mappings and, when nothing blocks, freezes one change set in the
 * destination. Approval, the production pre-change backup, the freshness re-check, journaled
 * writes, read-back and rollback are the change-set engine's; the destination objects each
 * plan relied on are re-checked before approval and again right before writing. Nothing
 * synchronizes continuously: later source edits are never propagated.
 */

export const PROMOTION_FOLDER = "ConfigurationPolicies"
export const PROMOTION_FOLDERS = ["ConfigurationPolicies", "CompliancePolicies", "DeviceConfigurations", "EndpointSecurityIntents"] as const
export type PromotionFolder = (typeof PROMOTION_FOLDERS)[number]
export const MAX_PROMOTION_ITEMS = 25

export interface PromotionItem {
  folder: string
  sourceId: string
  sourceName: string
  sourceVersion: string | null
  /** sha256 of the sanitized source configuration that was reviewed. */
  sourceHash: string
  /** Destination object chosen explicitly for an update; null creates a new policy. */
  destinationId: string | null
  action: "create" | "update"
  blocked: boolean
  findings: DependencyFinding[]
  /** How each tenant-specific reference resolved in the destination. */
  references: ReferenceResolution[]
  /** The destination objects the plan relied on, and their hash at planning time. */
  targetReads: TargetReads
  targetStateHash: string
}

export interface PromotionRecord extends ListedRecord {
  status: "blocked" | ChangeSetRecord["status"]
  sourceTenantId: string
  destinationTenantId: string
  ticket: string | null
  includeAssignments: boolean
  acknowledgeRedacted?: boolean
  items: PromotionItem[]
  changeSetId: string | null
  rollbackChangeSetId: string | null
  /** Set when a Sync run planned this record; the promotion route never lists or acts on it. */
  sync?: SyncPlanState
}

/** The Sync run of a target and the link state its plan was built from (see features/sync/links.ts). */
export interface SyncPlanState {
  runId: string
  /** Per `${folder}:${sourceId}`: the linked target policy the plan relied on, or null for none. */
  links?: Record<string, string | null>
  /** Fingerprint of the request options that shape what this plan writes (see sync/links.ts). */
  optionsHash?: string
  /**
   * The backup choice the admin approved this Sync target with; its apply and every retry use
   * it. Absent on targets approved before it was stored, where the change set's first claimed
   * apply decides it.
   */
  backup?: "new" | "none"
}

/** Reasons the calling workflow's own planning inputs changed; empty when unchanged. */
export type PlanCheck = () => string[] | Promise<string[]>

export interface PlanInput {
  sourceTenantId: string
  title: string
  ticket: string | null
  includeAssignments: boolean
  dropUnsupportedExclusions: boolean
  acknowledgeRedacted?: boolean
  /** Warning findings added to an item by the calling workflow; they never block it. */
  items: Array<{ sourceId: string; destinationId: string | null; folder?: string; notes?: DependencyFinding[] }>
  mappings: Mapping[]
  /** The workflow its change set belongs to; Sync passes "sync" and its run. */
  workflow?: "promotion" | "sync"
  sync?: SyncPlanState
}

export const PROMOTION_NOT_FOUND = "This promotion does not exist for this destination tenant."

export function getPromotion(deps: FeatureDeps, tenantId: string, id: string): Stored<PromotionRecord> {
  const record = deps.records.get<PromotionRecord>(DOMAINS.promotions, tenantId, id)
  if (!record) throw new FeatureError(PROMOTION_NOT_FOUND, 404)
  return record
}

/** The promotion with its status taken from its change set, which owns the outcome. */
export function syncPromotion(deps: FeatureDeps, tenantId: string, id: string): Stored<PromotionRecord> {
  const record = getPromotion(deps, tenantId, id)
  if (!record.changeSetId) return record
  const changeSet = deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId, record.changeSetId)
  if (!changeSet || (changeSet.status === record.status && changeSet.summary === record.summary)) return record
  return deps.records.update<PromotionRecord>(DOMAINS.promotions, tenantId, id, (current) => ({ ...current, status: changeSet.status, summary: changeSet.summary }), { actor: null, reason: `Change set is ${changeSet.status}` })!
}

/**
 * Plans a promotion: reads each selected source policy, reviews its dependencies and
 * targeting against the destination, and when nothing blocks freezes one change set in the
 * destination for review. Blocked plans are stored with their findings and no change set.
 */
export async function planPromotion(deps: FeatureDeps, destinationTenantId: string, input: PlanInput, actor: string | null): Promise<Stored<PromotionRecord>> {
  const destination = destinationTenantId.toLowerCase()
  const source = input.sourceTenantId.toLowerCase()
  if (source === destination) throw new FeatureError("Source and destination must be different tenants.")
  if (!input.items.length || input.items.length > MAX_PROMOTION_ITEMS) throw new FeatureError(`Select between 1 and ${MAX_PROMOTION_ITEMS} policies.`)
  const seen = new Set<string>()
  for (const item of input.items) {
    if (!isGraphId(item.sourceId) || (item.destinationId !== null && !isGraphId(item.destinationId))) throw new FeatureError("Invalid policy ID")
    const folder = item.folder ?? PROMOTION_FOLDER
    if (typeof folder !== "string" || !folder) throw new FeatureError("Invalid policy type")
    const key = `${folder.toLowerCase()}:${item.sourceId.toLowerCase()}`
    if (seen.has(key)) throw new FeatureError("A policy is selected twice.")
    seen.add(key)
  }
  const sourceGraph = await deps.graph(source)
  const listings = { source: createListingMemo(), target: createListingMemo() }
  const items: PromotionItem[] = []
  const operations: OperationInput[] = []
  for (const item of input.items) {
    const folder = item.folder ?? PROMOTION_FOLDER
    const type = typeForFolder(folder)
    if (!type) throw new FeatureError(`${folder} is not an Intune type TenuVault knows.`)
    let raw
    try {
      raw = await readCurrent(sourceGraph, type, item.sourceId)
    } catch (error) {
      throw new FeatureError(`A source policy could not be read. ${error instanceof Error ? error.message : String(error)}`, 502)
    }
    if (!raw) throw new FeatureError("A selected source policy no longer exists.", 404)
    const sourceVersion = typeof raw.lastModifiedDateTime === "string" ? raw.lastModifiedDateTime : null
    const snapshot = sanitizeSnapshot(type, raw).snapshot
    const resolved = await resolveTarget(deps, destination, {
      sourceTenantId: source,
      folder: type.folder,
      sourceObjectId: item.sourceId,
      targetObjectId: item.destinationId,
      includeAssignments: input.includeAssignments,
      dropUnsupportedExclusions: input.dropUnsupportedExclusions,
      acknowledgeRedacted: input.acknowledgeRedacted,
      mappings: input.mappings,
      sourceSnapshot: snapshot,
      verifyAssignments: input.workflow === "sync" && input.includeAssignments,
    }, listings)
    const promotable = (PROMOTION_FOLDERS as readonly string[]).includes(type.folder)
    const findings = promotable ? resolved.findings : [...resolved.findings, { code: "unsupported-type" as const, severity: "blocking" as const, message: `Promotion does not support ${type.label} yet. Supported: Settings Catalog policies, compliance policies, endpoint security policies and device configuration profiles.` }]
    // Notes of the calling workflow are warnings: they never decide whether the item is blocked.
    const notes = (item.notes ?? []).map((note) => ({ ...note, severity: note.severity === "blocking" ? "warning" as const : note.severity }))
    const blocked = resolved.blocked || !promotable
    const proposed = blocked ? { body: null, assignments: null } : resolved.proposed
    items.push({ folder: type.folder, sourceId: item.sourceId, sourceName: resolved.sourceName, sourceVersion, sourceHash: hashOf(comparableSnapshot(snapshot)), destinationId: item.destinationId, action: item.destinationId ? "update" : "create", blocked, findings: [...findings, ...notes], references: resolved.references, targetReads: resolved.targetReads, targetStateHash: resolved.targetStateHash })
    if (!blocked) operations.push({ folder: type.folder, action: item.destinationId ? "update" : "create", targetId: item.destinationId, proposed: proposed.body, assignments: input.includeAssignments ? proposed.assignments : null, source: { tenantId: source, objectId: item.sourceId, version: sourceVersion, label: resolved.sourceName } })
  }
  const blockedCount = items.filter((item) => item.blocked).length
  const promotion = deps.records.create<PromotionRecord>(DOMAINS.promotions, destination, {
    title: input.title,
    status: blockedCount ? "blocked" : "in-review",
    summary: blockedCount ? `${blockedCount} of ${items.length} policies are blocked; resolve findings and plan again.` : `${items.length} policies ready for review.`,
    sourceTenantId: source,
    destinationTenantId: destination,
    ticket: input.ticket,
    includeAssignments: input.includeAssignments,
    acknowledgeRedacted: input.acknowledgeRedacted === true,
    items,
    changeSetId: null,
    rollbackChangeSetId: null,
    ...(input.sync ? { sync: input.sync } : {}),
  }, { actor, reason: input.workflow === "sync" ? "Planned a Copy to Tenants target" : "Planned a promotion" })
  if (blockedCount) return promotion
  let changeSet: Stored<ChangeSetRecord>
  try {
    changeSet = await createChangeSet(deps, destination, {
    title: input.title,
    ticket: input.ticket,
    origin: { workflow: input.workflow ?? "promotion", recordId: promotion.id },
    sourceTenantId: source,
    sourceVersion: items.map((item) => `${item.sourceId}@${item.sourceVersion ?? "unknown"}`).join(",").slice(0, 2000),
    operations,
    // The resolved destination objects are part of the content hash an approval binds to.
    dependencies: items.flatMap((item) => item.references.filter((reference) => reference.targetId).map((reference) => ({ kind: reference.kind, sourceId: reference.sourceId, targetId: reference.targetId, name: reference.targetName, state: reference.state === "mapped" || reference.state === "portable" ? "verified" as const : "unknown" as const }))),
    }, actor)
  } catch (error) {
    // Keep the plan as evidence, but never as a promotion that looks ready.
    const message = error instanceof Error ? error.message : String(error)
    deps.records.update<PromotionRecord>(DOMAINS.promotions, destination, promotion.id, (current) => ({ ...current, status: "blocked", summary: `The change set could not be frozen: ${message}` }), { actor, reason: "Blocked: change set could not be created" })
    throw error
  }
  return deps.records.update<PromotionRecord>(DOMAINS.promotions, destination, promotion.id, (current) => ({ ...current, changeSetId: changeSet.id }), { actor, reason: "Froze the promotion into a change set" })!
}

export interface PromotionPreview {
  promotion: Stored<PromotionRecord>
  changeSet: ChangeSetPreview
  /** Source policies edited after planning. They are promoted as reviewed; later edits are not propagated. */
  sourceChanges: string[]
  /** Names of the groups and filters in the assignments shown for a copy, by ID. */
  assignmentNames?: Record<string, string>
}

/** Reasons the destination objects a promotion's plan relied on, or the caller's check, changed; empty when unchanged. */
async function staleDependencies(deps: FeatureDeps, tenantId: string, promotion: PromotionRecord, check?: PlanCheck): Promise<string[]> {
  return [...(await staleTargets(deps, tenantId, promotion.items.filter((item) => !item.blocked))), ...(check ? await check() : [])]
}

/**
 * The change-set preview plus a note on source edits made after planning. Changed destination
 * dependencies are listed as blockers, so the plan cannot be approved against them. Never writes.
 */
export async function previewPromotion(deps: FeatureDeps, tenantId: string, id: string, check?: PlanCheck): Promise<PromotionPreview> {
  const promotion = syncPromotion(deps, tenantId, id)
  if (!promotion.changeSetId) throw new FeatureError(`This ${noun(promotion)} is blocked. Resolve its findings and plan again.`, 409)
  const preview = await previewChangeSet(deps, tenantId, promotion.changeSetId)
  const changeSet = { ...preview, blockers: [...(await staleDependencies(deps, tenantId, promotion, check)), ...preview.blockers] }
  const sourceChanges: string[] = []
  try {
    const graph = await deps.graph(promotion.sourceTenantId)
    for (const item of promotion.items) {
      const type = typeForFolder(item.folder ?? PROMOTION_FOLDER)!
      const live = await readCurrent(graph, type, item.sourceId)
      if (!live) sourceChanges.push(`"${item.sourceName}" was deleted in the source after planning. The reviewed version is still ${promotion.sync ? "copied" : "promoted"}.`)
      else if (hashOf(comparableSnapshot(sanitizeSnapshot(type, live).snapshot)) !== item.sourceHash) sourceChanges.push(`"${item.sourceName}" changed in the source after planning. Only the reviewed version is ${promotion.sync ? "copied" : "promoted"}; plan again to include later edits.`)
    }
  } catch (error) {
    sourceChanges.push(`The source tenant could not be re-read: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!promotion.sync || !promotion.includeAssignments) return { promotion, changeSet, sourceChanges }
  const shown = preview.operations.flatMap((operation) => [...(operation.assignments?.current ?? []), ...(operation.assignments?.proposed ?? [])])
  return { promotion, changeSet, sourceChanges, assignmentNames: await assignmentNames(await deps.graph(tenantId), shown, promotion.items.flatMap((item) => item.references)) }
}

/** What a promotion's messages call it: Copy to Tenants plans a copy per target, Dev to Prod a promotion. */
const noun = (promotion: PromotionRecord) => (promotion.sync ? "copy" : "promotion")

/** Approves the promotion's change set after re-checking the destination dependencies it relies on. */
export async function approvePromotion(deps: FeatureDeps, tenantId: string, id: string, input: { contentHash: string; targetFingerprint: string; reviewer?: string | null; note?: string | null; check?: PlanCheck }, actor: string | null): Promise<Stored<ChangeSetRecord>> {
  const promotion = getPromotion(deps, tenantId, id)
  if (!promotion.changeSetId) throw new FeatureError(`This ${noun(promotion)} is blocked. Resolve its findings and plan again.`, 409)
  const { check, ...approval } = input
  const stale = await staleDependencies(deps, tenantId, promotion, check)
  if (stale.length) throw new FeatureError(`This ${noun(promotion)} cannot be approved: ${stale.join(" ")}`, 409)
  return approveChangeSet(deps, tenantId, promotion.changeSetId, approval, actor)
}

/**
 * Applies the promotion's approved change set into the destination: freshness re-check of the
 * target and of the mapped dependencies, production pre-change backup (fail closed), a second
 * dependency re-check, capture, journaled writes with read-back.
 */
export async function applyPromotion(deps: FeatureDeps, tenantId: string, id: string, input: { contentHash: string; confirmed: boolean; backup?: "new" | "none"; resolveBackup?: ApplyInput["resolveBackup"]; check?: PlanCheck; onSettled?: ApplyInput["onSettled"] }, actor: string | null): Promise<{ promotion: Stored<PromotionRecord>; changeSet: Stored<ChangeSetRecord> }> {
  const promotion = getPromotion(deps, tenantId, id)
  if (!promotion.changeSetId) throw new FeatureError(`This ${noun(promotion)} is blocked. Resolve its findings and plan again.`, 409)
  const { check, ...apply } = input
  try {
    const changeSet = await applyChangeSet(deps, tenantId, promotion.changeSetId, { ...apply, dependencyCheck: () => staleDependencies(deps, tenantId, promotion, check) }, actor)
    return { promotion: syncPromotion(deps, tenantId, id), changeSet }
  } catch (error) {
    syncPromotion(deps, tenantId, id)
    throw error
  }
}

/** The promotion's change set, for approval and rollback calls. */
export function promotionChangeSet(deps: FeatureDeps, tenantId: string, id: string): Stored<ChangeSetRecord> {
  const promotion = getPromotion(deps, tenantId, id)
  if (!promotion.changeSetId) throw new FeatureError(`This ${noun(promotion)} is blocked and has no change set.`, 409)
  return getChangeSet(deps, tenantId, promotion.changeSetId)
}

/** The rollback change set created for the promotion; it only writes to the destination. */
export function promotionRollback(deps: FeatureDeps, tenantId: string, id: string): Stored<ChangeSetRecord> {
  const promotion = getPromotion(deps, tenantId, id)
  if (!promotion.rollbackChangeSetId) throw new FeatureError(`No rollback was created for this ${noun(promotion)}. Preview and create one first.`, 409)
  const rollback = getChangeSet(deps, tenantId, promotion.rollbackChangeSetId)
  if (rollback.kind !== "rollback" || rollback.rollbackOf !== promotion.changeSetId) throw new FeatureError(`The rollback of this ${noun(promotion)} does not match its change set.`, 409)
  return rollback
}
