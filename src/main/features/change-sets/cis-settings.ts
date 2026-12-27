import type { Item, Json } from "../../../shared/intune/registry"
import { FeatureError } from "../route"
import { containsExpected } from "./model"

const changed = "The target tenant changed since your preview. Preview again before approving."
const invalid = "A setting ID is missing, unreadable or duplicated. Review the policy manually in Intune."
function manual(id: string): never {
  throw new FeatureError(`Setting "${id}" changed or cannot be matched safely. Restore it manually in Intune.`, 409)
}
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

// A plain group is the only container with stable child identities. A single
// entry in a collection is not proof of a maximum cardinality of one.
function plainGroup(instance: Item) {
  const { groupSettingValue, ...metadata } = instance
  if (!object(groupSettingValue)) return null
  const { children, ...fields } = groupSettingValue
  try {
    return { structure: { metadata, fields }, children: byId(children), fields }
  } catch (error) {
    if (error instanceof FeatureError) return null
    throw error
  }
}

function inverse(before: Item, applied: Item, live: Item): Item {
  if (same(before, applied) || same(before, live)) return live
  if (same(applied, live)) return before
  const old = plainGroup(before), sent = plainGroup(applied), now = plainGroup(live)
  if (!old || !sent || !now || !same(old.structure, sent.structure) || !same(sent.structure, now.structure) ||
      old.children.size !== sent.children.size || sent.children.size !== now.children.size ||
      [...now.children.keys()].some(id => !old.children.has(id) || !sent.children.has(id))) {
    return manual(String(before.settingDefinitionId))
  }
  const children = [...now.children].map(([id, child]) => inverse(old.children.get(id)!, sent.children.get(id)!, child))
  return { ...live, groupSettingValue: { ...now.fields, children } }
}

export function cisSettings(live: Item, desired: Item, selected: string[], applied?: Item) {
  const current = byId(live.settings, true)
  const proposed = byId(desired.settings, true)
  const expected = applied && byId(applied.settings, true)
  if (!selected.length) throw new FeatureError(changed, 409)
  let restoredAll = true
  for (const id of selected) {
    const value = proposed.get(id)
    const before = current.get(id)
    if (!value || !before || (expected && !expected.has(id))) manual(id)
    if (expected) {
      const restored = inverse(value.settingInstance as Item, expected.get(id)!.settingInstance as Item, before.settingInstance as Item)
      if (!same(before.settingInstance, restored)) restoredAll = false
      current.set(id, { ...before, settingInstance: restored })
    } else current.set(id, value)
  }
  const { assignments: _scope, ...body } = live
  return { alreadyRestored: !!expected && restoredAll, body: { ...body, settings: [...current.values()] } as Item }
}

export function changedRoots(captured: Item, proposed: Item) {
  const previous = byId(captured.settings, true)
  return [...byId(proposed.settings, true)].filter(([id, value]) =>
    !same(previous.get(id)?.settingInstance, value.settingInstance)).map(([id]) => id)
}
