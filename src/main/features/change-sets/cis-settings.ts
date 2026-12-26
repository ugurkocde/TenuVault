import type { Item } from "../../../shared/intune/registry"
import { FeatureError } from "../route"
import { hashOf } from "./model"

const changed = "The target tenant changed since your preview. Preview again before approving."

function settingsOf(policy: Item) {
  if (!Array.isArray(policy.settings)) throw new FeatureError(changed, 409)
  const settings = new Map<string, Item>()
  for (const setting of policy.settings as Item[]) {
    const id = (setting?.settingInstance as Item | undefined)?.settingDefinitionId
    if (typeof id !== "string" || !id || settings.has(id)) throw new FeatureError(changed, 409)
    settings.set(id, setting)
  }
  return settings
}

/** A Settings Catalog PUT sends a complete policy. Start from the last read,
 * replacing only the selected roots. Never copy targeting or unrelated fields
 * from the old proposal or the rollback capture. */
export function cisSettings(live: Item, desired: Item, selected: string[], applied?: Item) {
  const current = settingsOf(live)
  const proposed = settingsOf(desired)
  const expected = applied && settingsOf(applied)
  if (!selected.length) throw new FeatureError(changed, 409)
  let edited = false
  for (const id of selected) {
    const value = proposed.get(id)
    const before = current.get(id)
    if (!value || !before) throw new FeatureError(changed, 409)
    if (expected && hashOf(expected.get(id)?.settingInstance ?? null) !== hashOf(before.settingInstance)) edited = true
    current.set(id, value)
  }
  const { assignments: _scope, ...body } = live
  return { body: { ...body, settings: [...current.values()] } as Item, edited }
}

/** Before root IDs were recorded, recover only settings whose values changed. */
export function changedRoots(captured: Item, proposed: Item) {
  const previous = settingsOf(captured)
  return [...settingsOf(proposed)].filter(([id, value]) =>
    hashOf(previous.get(id)?.settingInstance ?? null) !== hashOf(value.settingInstance)).map(([id]) => id)
}
