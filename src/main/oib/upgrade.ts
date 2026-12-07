import type { Item, Json } from "../../shared/intune/registry"
import { canonical, policySettingIndex, sameSettingValue } from "../../shared/oib/compare"
import { oibIdentity, sameOibIdentity } from "../../shared/oib/identity"
import { policyVersion } from "../../shared/oib/match"
import { installedRunObjects, type OibMergeReview, type OibPlatform, type OibPolicy, type OibRun, type OibSettingChoice } from "../../shared/oib/types"
import { replaceTenantVariables } from "../../shared/oib/variables"
import { classifySetting, comparePolicy, mergePolicy, settingsByKey, type SettingDecision } from "../features/baseline-upgrades/merge"
import { hashOf } from "../features/change-sets/model"
import { settingValueHash, type Customization } from "./acceptance"
import { loadPack, oibVersions, rememberCommit } from "./source"

const CATALOG = "ConfigurationPolicies"
const ADMIN_TEMPLATES = "GroupPolicyConfigurations"

export async function installedSnapshot(platform: OibPlatform, policy: OibPolicy, targetId: string, localName: string, local: Item, tenant: string, runs: OibRun[]): Promise<Item | null> {
  const identity = oibIdentity(platform, localName, local.description)
  const recorded = runs.find(run => run.platform === platform && run.kind === "deploy" &&
    installedRunObjects(run).some(entry => entry.folder === policy.folder && entry.id === targetId && !entry.partial))
  async function snapshot(commit: string, tag?: string, recordedName?: string): Promise<Item | null> {
    const pack = await loadPack(platform, commit, tag)
    const candidates = pack.catalog.policies.filter(candidate => {
      if (candidate.folder !== policy.folder) return false
      if (recordedName && candidate.name === recordedName) return true
      const priorIdentity = { platform, oibId: candidate.oibId, policyBaseName: oibIdentity(platform, candidate.name, undefined).policyBaseName }
      const sameVersion = policyVersion(candidate.name) === policyVersion(localName)
      const lineage = !!candidate.oibId && policy.previousVersions.includes(candidate.oibId)
      return sameOibIdentity(identity, priorIdentity) || (sameVersion && lineage && !identity.oibId)
    })
    const found = candidates.length === 1 ? pack.items.get(candidates[0]!.source) : undefined
    return found ? replaceTenantVariables(found.snapshot, tenant) : null
  }
  if (recorded?.commit && /^[a-f0-9]{40}$/i.test(recorded.commit)) {
    const installed = installedRunObjects(recorded).find(entry => entry.id === targetId && entry.folder === policy.folder)
    try {
      rememberCommit(recorded.commit)
      const base = await snapshot(recorded.commit, undefined, installed?.name)
      if (base) return base
    } catch { /* The release list may still identify the installed pack. */ }
  }
  const version = policyVersion(localName)
  if (!version) return null
  try {
    const versions = await oibVersions()
    const release = versions.releases.find(entry => entry.platform === platform && entry.version === version)
    return release ? await snapshot(release.commit, release.tag) : null
  } catch {
    return null
  }
}

function flatInstances(folder: string, policy: Item | null): Map<string, Item> {
  return new Map([...policySettingIndex(folder, policy ?? {}) ?? []].map(([key, { value }]) => [key, {
    settingDefinitionId: key,
    "@odata.type": Array.isArray(value) ? "array" : typeof value,
    value: value ?? null,
  }]))
}

function applyFlatChoice(target: Item, key: string, value: Json | undefined): void {
  if (value === undefined) delete target[key]
  else Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
}

export function prepareUpgrade(folder: string, base: Item | null, local: Item, upstream: Item, records: Customization[], choices: Record<string, OibSettingChoice> = {}) {
  const localIndex = policySettingIndex(folder, local)
  const nextIndex = policySettingIndex(folder, upstream)
  const baseIndex = base && policySettingIndex(folder, base)
  const current = records.filter(record => !record.kind && (record.source === "oib" ? record.valueHash === settingValueHash(localIndex?.get(record.settingKey)?.value) : localIndex?.has(record.settingKey)))
  const documented = new Map(current.map(record => [record.settingKey, record]))
  const removed = records.filter(record => !record.kind && !nextIndex?.has(record.settingKey) && (!baseIndex || baseIndex.has(record.settingKey)))
  const removedKeys = new Set(removed.map(record => record.settingKey))
  const preview: Omit<OibMergeReview, "source" | "fingerprint" | "name"> = {
    baseKnown: !!base, conflicts: [], kept: 0, updated: 0, removed: [], warnings: [], blockers: [],
  }
  const resolutions = Object.create(null) as Record<string, OibSettingChoice>
  const kept: Customization[] = []
  const overwritten: Customization[] = []
  let snapshot = upstream
  if (folder === ADMIN_TEMPLATES) {
    const changed = (key: string) => settingValueHash(localIndex?.get(key)?.value) !== settingValueHash(nextIndex?.get(key)?.value)
    const lost = new Set(current.map(record => record.settingKey))
    if (baseIndex && localIndex) {
      for (const key of new Set([...baseIndex.keys(), ...localIndex.keys()])) {
        if (settingValueHash(baseIndex.get(key)?.value) !== settingValueHash(localIndex.get(key)?.value)) lost.add(key)
      }
    }
    preview.warnings.push("Administrative templates are replaced with the new version.")
    overwritten.push(...current.filter(record => changed(record.settingKey)))
    for (const key of lost) {
      if (changed(key)) {
        preview.warnings.push(`${localIndex?.get(key)?.label ?? documented.get(key)?.title ?? key} will be replaced.`)
      }
    }
  } else if (localIndex && nextIndex) {
    let decisions: SettingDecision[]
    const comparison = folder === CATALOG
      ? comparePolicy(base, local, upstream, (a, b) => sameSettingValue(canonical(a), canonical(b)))
      : undefined
    if (comparison) {
      preview.blockers = comparison.blockers
      decisions = comparison.settings
    } else {
      const [old, mine, next] = [flatInstances(folder, base), flatInstances(folder, local), flatInstances(folder, upstream)]
      const keys = new Set([...old.keys(), ...mine.keys(), ...next.keys()])
      decisions = [...keys].map(key => classifySetting(key, old.get(key), mine.get(key), next.get(key), !!base))
      if (local["@odata.type"] && upstream["@odata.type"] && local["@odata.type"] !== upstream["@odata.type"]) preview.blockers.push("The new release uses a different policy type.")
    }
    const selected = new Map<string, OibSettingChoice>()
    preview.removed = removed.map(record => ({ key: record.settingKey, label: localIndex.get(record.settingKey)?.label ?? record.title }))
    for (const decision of decisions) {
      const { key, kind } = decision
      let side: OibSettingChoice = kind.startsWith("upstream-") || kind === "converged" ? "upstream" : "local"
      const acceptedUpstreamChange = documented.has(key) && !removedKeys.has(key) && kind.startsWith("upstream-")
      if (decision.needsResolution || acceptedUpstreamChange) {
        const defaultChoice = documented.has(key) ? "local" : "upstream"
        if (!removedKeys.has(key)) {
          preview.conflicts.push({ key, label: localIndex.get(key)?.label ?? nextIndex.get(key)?.label ?? key,
            mine: decision.local, upstream: decision.upstream, note: decision.note ?? "This release changes a value you accepted.", defaultChoice })
        }
        side = removedKeys.has(key) ? "upstream" : (Object.hasOwn(choices, key) ? choices[key]! : defaultChoice)
        resolutions[key] = side
      }
      selected.set(key, side)
      if (side === "local" && (kind === "local-kept" || decision.needsResolution || acceptedUpstreamChange || kind === "unsupported")) {
        const customized = !comparison || !baseIndex || !sameSettingValue(baseIndex.get(key)?.value, localIndex.get(key)?.value)
        if (customized) preview.kept++
      }
      if (side === "upstream" && kind !== "converged") preview.updated++
      const record = documented.get(key)
      if (record && !removedKeys.has(key)) {
        if (side === "local" || kind === "converged") kept.push(record)
        else overwritten.push(record)
      }
    }
    if (!preview.blockers.length) {
      if (comparison) {
        const merged = settingsByKey(mergePolicy(base, local, upstream, resolutions, comparison))
        const original = settingsByKey(local)
        for (const [key, side] of selected) {
          if (removedKeys.has(key)) merged.delete(key)
          else if (side === "local" && Object.hasOwn(resolutions, key)) {
            const instance = original.get(key)
            if (instance) merged.set(key, instance)
            else merged.delete(key)
          }
        }
        snapshot = { ...upstream, settings: [...merged.values()].map(settingInstance => ({ settingInstance })) }
      } else {
        snapshot = { ...upstream }
        for (const [key, side] of selected) {
          if (side === "local" && !removedKeys.has(key)) applyFlatChoice(snapshot, key, local[key] ?? null)
          else if (localIndex.has(key) && !nextIndex.has(key)) applyFlatChoice(snapshot, key, upstream[key] ?? null)
        }
      }
    }
  } else {
    preview.warnings.push("This policy type is replaced with the new version.")
  }
  const fingerprint = hashOf({ folder, base, local, upstream, records: records.map(record => [record.id, record.version, record.valueHash, record.kind]) })
  return { preview: { ...preview, fingerprint }, snapshot, kept, overwritten, removed: folder === ADMIN_TEMPLATES ? [] : removed }
}

export function resetSetting(folder: string, local: Item, baseline: Item, key: string): Item {
  const localIndex = policySettingIndex(folder, local)
  const baseIndex = policySettingIndex(folder, baseline)
  if (!localIndex?.has(key) && !baseIndex?.has(key)) throw new Error("This setting no longer exists. Validate the policy again.")
  const snapshot = { ...local }
  const property = folder === CATALOG ? "settings" : folder === ADMIN_TEMPLATES ? "definitionValues" : null
  if (property) {
    const settings = (policy: Item): Json[] => Array.isArray(policy[property]) ? policy[property] : []
    const hasKey = (entry: Json) => policySettingIndex(folder, { [property]: [entry] })?.has(key)
    snapshot[property] = [...settings(local).filter(entry => !hasKey(entry)), ...settings(baseline).filter(hasKey)]
  } else {
    applyFlatChoice(snapshot, key, baseline[key] ?? null)
  }
  return snapshot
}
