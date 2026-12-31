import { expect, it } from "vitest"
import { compareLargePage, largeContents } from "../src/main/backup/large-page"
import { LARGE_DISPLAY_NAME_MAX, indexPath, largeIndexes, readIndexShard } from "../src/shared/large-backup"
const folder = "DeviceConfigurations"
const descriptor = (count: number) => ({ Items: {}, LargeItems: { [folder]: { version: 1, count, shards: Math.ceil(count / 1000), complete: true } } })
const shard = (value: unknown) => async () => Buffer.from(JSON.stringify(value))
const hash = "A".repeat(22)
const entry = (at: number, changed = false) => ({ id: `id-${String(at).padStart(6, "0")}`, file: `id-${String(at).padStart(6, "0")}.json`, hash: changed ? "B".repeat(22) : hash })
it("reads only the requested bounded contents shard and exposes remaining pages", async () => {
  const read: string[] = []
  const entries = Array.from({ length: 1000 }, (_, i) => i === 0 ? { ...entry(42000), displayName: "Example profile" } : entry(42000 + i))
  const result = await largeContents(descriptor(100_000), "backup", 42, async name => { read.push(name); return entries })
  expect(read).toEqual([indexPath(folder, 42)])
  expect(result.content.groups[0]?.policies).toHaveLength(1000)
  expect(result.content.groups[0]?.policies.slice(0, 2).map(item => item.displayName)).toEqual(["Example profile", entry(42001).id])
  expect(result.hasMore).toBe(true)
  await expect(largeContents(descriptor(5), "backup", -1, async () => [])).rejects.toThrow("page")
})
it("accepts legacy entries and bounded display names in the same shard", () => {
  const entries = [entry(0), { ...entry(1), displayName: "A".repeat(LARGE_DISPLAY_NAME_MAX) }]
  expect(readIndexShard(entries, 2)).toEqual(entries)
})
it.each([42, null, "A".repeat(LARGE_DISPLAY_NAME_MAX + 1)])("rejects an invalid display name (%#)", displayName => {
  expect(() => readIndexShard([{ ...entry(0), displayName }], 1)).toThrow("entry")
})
it("merges additions, changes and removals without reading snapshots or the full indexes", async () => {
  const before = [entry(0), entry(2), entry(3)], after = [entry(1), entry(2, true), entry(3)]
  expect(await compareLargePage(folder, descriptor(3), descriptor(3), [0, 0], shard(before), shard(after))).toEqual({ changes: [{ id: entry(0).id, change: "removed" }, { id: entry(1).id, change: "added" }, { id: entry(2).id, change: "modified" }], examined: 4, unchanged: 1, next: null })
})
it("caps a comparison window at 200 changes and resumes with a pair-scoped cursor", async () => {
  const read = shard(Array.from({ length: 1000 }, (_, i) => entry(i)))
  const changed = shard(Array.from({ length: 1000 }, (_, i) => entry(i, true)))
  const first = await compareLargePage(folder, descriptor(1000), descriptor(1000), [0, 0], read, changed)
  expect(first.changes).toHaveLength(200)
  expect(first.next).toEqual([200, 200])
  await expect(compareLargePage(folder, descriptor(1), descriptor(1), [100, 0], read, changed)).rejects.toThrow("cursor")
})
it("rejects malformed, duplicate and out-of-order inventory entries and incomplete coverage", async () => {
  expect(() => largeIndexes({ LargeItems: { X: { version: 1, count: 2000, shards: 1, complete: true } } })).toThrow("inventory")
  expect(() => readIndexShard([entry(0), entry(0)], 2)).toThrow("entry")
  expect(() => readIndexShard([{ ...entry(0), file: "../x.json" }], 1)).toThrow("entry")
  expect(() => readIndexShard([], 1)).toThrow("shard")
  const before = descriptor(1); before.LargeItems[folder]!.complete = false
  await expect(compareLargePage(folder, before, descriptor(1), [0, 0], shard([]), shard([]))).rejects.toThrow("completely")
})
it("does not label a hidden-only fingerprint difference as modified", async () => {
  const metadata = { ...descriptor(1), RedactedFolders: [folder] }
  const read = (changed: boolean) => async (path: string) => Buffer.from(JSON.stringify(path === indexPath(folder, 0)
    ? [entry(0, changed)] : { id: entry(0).id, password: changed ? "after" : "before" }))
  expect(await compareLargePage(folder, metadata, metadata, [0, 0], read(false), read(true)))
    .toMatchObject({ changes: [], notCompared: 1, unchanged: 0 })
})
