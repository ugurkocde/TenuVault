import { expect, it } from "vitest"
import { cisSettings } from "../src/main/features/change-sets/cis-settings"
import type { Item } from "../src/shared/intune/registry"

const leaf = (settingDefinitionId: string, value: string) => ({ settingDefinitionId, choiceSettingValue: { value, children: [] } })
const policy = (instance: Item) => ({ settings: [{ settingInstance: instance }] })
const wrap = (key: string, children: Item[]) => ({ settingDefinitionId: "root", [key]: key.endsWith("CollectionValue") ? [{ children }] : { children, value: "parent" } })
it.each(["groupSettingValue", "groupSettingCollectionValue", "choiceSettingValue"])("undo merges nested %s children by definition", key => {
  const root = (value: string, sibling: string, ...added: Item[]) => policy(wrap(key, [wrap("choiceSettingValue", [leaf("fixed", value), leaf("other", sibling), ...added])]))
  const live = root("on", "later", leaf("new", "kept"))
  const undo = cisSettings(live, root("off", "old"), ["root"], root("on", "old"))
  expect(undo).toEqual({ edited: false, body: root("off", "later", leaf("new", "kept")) })
})
it("ignores server nulls, blocks duplicate IDs and ambiguous collections", () => {
  const before = policy(leaf("root", "off"))
  const after = policy(leaf("root", "on"))
  expect(cisSettings(policy({ ...leaf("root", "on"), settingInstanceTemplateReference: null }), before, ["root"], after).edited).toBe(false)
  expect(() => cisSettings({ settings: [...before.settings, ...before.settings] }, after, ["root"])).toThrow(/duplicate/i)
  const group = (v: string) => policy({ settingDefinitionId: "root", groupSettingCollectionValue: [v, "b"].map(x => ({ children: [leaf("setting", x)] })) })
  expect(() => cisSettings(group("later"), group("off"), ["root"], group("on"))).toThrow(/manually/)
})
