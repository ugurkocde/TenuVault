import { expect, it } from "vitest"
import { cisSettings } from "../src/main/features/change-sets/cis-settings"
import type { Item } from "../src/shared/intune/registry"

const leaf = (settingDefinitionId: string, value: string, children: Item[] = []) => ({ settingDefinitionId, choiceSettingValue: { value, children } })
const policy = (instance: Item) => ({ settings: [{ settingInstance: instance }] })
const group = (...children: Item[]) => ({ settingDefinitionId: "root", groupSettingValue: { children } })
const collection = (name: string, value: string) => ({ settingDefinitionId: "root", groupSettingCollectionValue: [{ children: [leaf("name", name), leaf("act", value)] }] })
const undo = (before: Item, applied: Item, live: Item) => cisSettings(policy(live), policy(before), ["root"], policy(applied)).body

it("merges only uniquely identified children in structurally matching plain groups", () => {
  const root = (value: string, sibling: string) => group(group(leaf("fixed", value), leaf("other", sibling)))
  expect(undo(root("off", "old"), root("on", "old"), root("on", "later"))).toEqual(policy(root("off", "later")))
})
it.each([
  ["option with new children", leaf("root", "A", [leaf("x", "1")]), leaf("root", "B"), leaf("root", "B", [leaf("y", "1")])],
  ["single entry replaced", collection("A", "allow"), collection("A", "block"), collection("B", "block")],
  ["third option", leaf("root", "A"), leaf("root", "B", [leaf("c", "1")]), leaf("root", "C", [leaf("d", "1")])],
  ["parent switched off", leaf("root", "on", [leaf("c", "1")]), leaf("root", "on", [leaf("c", "2")]), leaf("root", "off")],
  ["changed group structure", group(leaf("x","1")), group(leaf("x","2")), group(leaf("x","2"), leaf("y","3"))],
  ["duplicate children", group(leaf("x","1"),leaf("x","2")), group(leaf("x","3"),leaf("x","2")), group(leaf("x","3"),leaf("x","4"))],
  ["collection sibling", collection("A","off"), collection("A","on"), collection("B","on")],
  ["array", { settingDefinitionId:"root", values:[1] }, { settingDefinitionId:"root", values:[2] }, { settingDefinitionId:"root", values:[2,3] }],
] as [string, Item, Item, Item][])("restores %s as a unit only when unchanged", (_, before, applied, live) => {
  expect(undo(before, applied, applied)).toEqual(policy(before))
  expect(() => undo(before, applied, live)).toThrow(/root.*manually/i)
})
it("ignores server nulls and blocks duplicate root IDs", () => {
  const before = policy(leaf("root", "off"))
  const after = policy(leaf("root", "on"))
  expect(cisSettings(policy({ ...leaf("root", "on"), settingInstanceTemplateReference: null }), before, ["root"], after).body).toEqual(before)
  expect(() => cisSettings({ settings: [...before.settings, ...before.settings] }, after, ["root"])).toThrow(/duplicate/i)
})
