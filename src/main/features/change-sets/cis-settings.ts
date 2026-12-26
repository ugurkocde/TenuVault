import type { Item, Json } from "../../../shared/intune/registry"
import { FeatureError } from "../route"
import { containsExpected } from "./model"

const changed = "The target tenant changed since your preview. Preview again before approving."
const invalid = "A setting ID is missing, unreadable or duplicated. Review the policy manually in Intune."
const ambiguous = "These collection entries cannot be matched safely. Restore the changed values manually in Intune."
const object = (v: Json | undefined): v is Item => !!v && typeof v === "object" && !Array.isArray(v)
const same = (a: Json | undefined, b: Json | undefined) => containsExpected(a, b) && containsExpected(b, a)

function byId(values: Json | undefined, roots = false) {
  if (!Array.isArray(values)) throw new FeatureError(invalid, 409)
  const map = new Map<string, Item>()
  for (const value of values) {
    const instance = object(value) && roots ? value.settingInstance : value
    const id = object(instance) && instance.settingDefinitionId
    if (!object(value) || typeof id !== "string" || !id.trim() || map.has(id)) throw new FeatureError(invalid, 409)
    map.set(id, value)
  }
  return map
}

/** Invert the captured-to-applied delta on top of today's value. Child settings
 * are identified by definition, never array position. Repeated anonymous group
 * entries have no stable identity, so a later edit requires manual recovery. */
function inverse(before: Json | undefined, applied: Json | undefined, live: Json | undefined, key: string, mark: () => void): Json | undefined {
  if (same(before, applied)) return live
  if (key === "children") {
    const old = byId(before ?? [])
    const sent = byId(applied ?? [])
    const now = byId(live ?? [])
    for (const id of new Set([...old.keys(), ...sent.keys()])) {
      const restored = inverse(old.get(id), sent.get(id), now.get(id), id, mark)
      if (object(restored)) now.set(id, restored)
      else now.delete(id)
    }
    return [...now.values()]
  }
  if (object(before) && object(applied) && object(live)) {
    const merged = { ...live }
    for (const field of new Set([...Object.keys(before), ...Object.keys(applied)])) {
      const result = inverse(before[field], applied[field], live[field], field, mark)
      if (result === undefined) delete merged[field]
      else merged[field] = result
    }
    return merged
  }
  if (key.endsWith("CollectionValue") && [before, applied, live].some(v => Array.isArray(v) && v.some(x => object(x) && "children" in x))) {
    if (Array.isArray(before) && Array.isArray(applied) && Array.isArray(live) && before.length === 1 && applied.length === 1 && live.length === 1) {
      return [inverse(before[0], applied[0], live[0], "", mark) ?? null]
    }
    if (!same(live, applied)) throw new FeatureError(ambiguous, 409)
  }
  if (!same(applied, live)) {
    if ((object(live) && !object(before)) || (Array.isArray(live) && !same(live, before))) throw new FeatureError(ambiguous, 409)
    mark()
  }
  return before
}

export function cisSettings(live: Item, desired: Item, selected: string[], applied?: Item) {
  const current = byId(live.settings, true)
  const proposed = byId(desired.settings, true)
  const expected = applied && byId(applied.settings, true)
  if (!selected.length) throw new FeatureError(changed, 409)
  let edited = false
  for (const id of selected) {
    const value = proposed.get(id)
    const before = current.get(id)
    if (!value || !before || (expected && !expected.has(id))) throw new FeatureError(changed, 409)
    if (expected) {
      const restored = inverse(value.settingInstance, expected.get(id)!.settingInstance, before.settingInstance, "", () => { edited = true })
      if (!object(restored)) throw new FeatureError(ambiguous, 409)
      current.set(id, { ...before, settingInstance: restored })
    } else current.set(id, value)
  }
  const { assignments: _scope, ...body } = live
  return { body: { ...body, settings: [...current.values()] } as Item, edited }
}

export function changedRoots(captured: Item, proposed: Item) {
  const previous = byId(captured.settings, true)
  return [...byId(proposed.settings, true)].filter(([id, value]) =>
    !same(previous.get(id)?.settingInstance, value.settingInstance)).map(([id]) => id)
}
