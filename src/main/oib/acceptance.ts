import type { Json } from "../../shared/intune/registry"
import { sameOibIdentity, type OibIdentity } from "../../shared/oib/identity"
import type { OibAcceptance, PolicyValidation, SettingDiff } from "../../shared/oib/types"
import { normalize } from "../features/baseline-upgrades/merge"
import { hashOf } from "../features/change-sets/model"
import type { Stored } from "../features/records"
import type { CustomizationRecord } from "../features/standards/service"

export type Customization = Stored<CustomizationRecord>

export function settingValueHash(value: Json | undefined): string {
  return hashOf(normalize(value))
}

export function activeOibCustomizations(records: Customization[], identity: OibIdentity, now: Date): Customization[] {
  return records.filter(record => record.source === "oib" && record.status === "active" &&
    (!record.expiresAt || Date.parse(record.expiresAt) > now.getTime()) && sameOibIdentity(record, identity))
}

export function acceptanceOf(record: Customization): OibAcceptance {
  return { id: record.id, acceptedAt: record.createdAt, reason: record.reason, owner: record.owner }
}

export function annotateValidation(policy: PolicyValidation, records: Customization[], now: Date): PolicyValidation {
  const { identity, result } = policy
  if (!identity || !result || result.compliant) return policy
  const byKey = new Map<string, Customization[]>()
  for (const record of activeOibCustomizations(records, identity, now)) {
    if (record.kind === "policy-version") continue
    const entries = byKey.get(record.settingKey) ?? []
    entries.push(record)
    byKey.set(record.settingKey, entries)
  }
  const annotate = (entries: SettingDiff[]) => entries.map(entry => {
    const diff = { ...entry, accepted: undefined, changedSinceAcceptedAt: undefined } as SettingDiff
    const candidates = byKey.get(diff.settingDefinitionId)
    if (!diff.tenantValueHash || !candidates?.length) return diff
    const accepted = candidates.find(record => record.valueHash === diff.tenantValueHash)
    if (accepted) diff.accepted = acceptanceOf(accepted)
    else diff.changedSinceAcceptedAt = candidates[0]!.createdAt
    return diff
  })
  const mismatches = annotate(result.mismatches)
  const oibOnly = annotate(result.oibOnly)
  const tenantOnly = annotate(result.tenantOnly)
  const diffs = [...mismatches, ...oibOnly, ...tenantOnly]
  const acceptedCount = new Set(diffs.filter(diff => diff.accepted).map(diff => diff.settingDefinitionId)).size
  const expectedDiffs = (result.different ?? 0) + (result.missing ?? 0) + (result.extra ?? 0)
  const status = acceptedCount > 0 && acceptedCount >= expectedDiffs && diffs.every(diff => diff.accepted) ? "accepted" : "drifted"
  return { ...policy, status, acceptedCount, result: { ...result, mismatches, oibOnly, tenantOnly } }
}
