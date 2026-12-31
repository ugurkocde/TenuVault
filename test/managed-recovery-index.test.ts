import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { BackupKeys } from "../src/main/backup/keys"
import { checkedS3, DesktopCopies, sameCopyLocation } from "../src/main/managed-backup/desktop"
import { parseRecoveryIndex, readRecoveryIndex } from "../src/main/managed-backup/recovery-index"
import { memoryStore } from "./helpers"

const tenant = randomUUID()
const location = { kind: "s3", region: "eu-north-1", bucket: "test-bucket", owner: "123456789012", prefix: "example/backup" } as const
const entry = { backupId: "backup-2026-12-15-010000", capturedAt: "2026-12-15T01:00:00.000Z", catalog: "a".repeat(64) + ".tvc" }
const sample = { version: 1, tenant, destination: location, entries: [entry] }

it("reads legacy indexes newest first and only returns approved fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "tv-index-"))
  try {
    const file = join(root, "index.json")
    const newer = { backupId: "backup-2026-12-16-010000", capturedAt: "2026-12-16T01:00:00.000Z", catalog: "b".repeat(64) + ".tvc" }
    await writeFile(file, JSON.stringify({ ...sample, destination: { ...location, endpoint: "ignored", kmsKey: "ignored" }, entries: [{ ...entry, path: "ignored" }, newer] }))
    expect(await readRecoveryIndex(file, tenant.toUpperCase())).toEqual({ destination: location, entries: [newer, entry] })
    await expect(readRecoveryIndex(file, randomUUID())).rejects.toThrow("different tenant")
    await expect(readRecoveryIndex(root, tenant)).rejects.toThrow()
    await writeFile(file, " ".repeat(16 * 1024 * 1024) + "{}")
    await expect(readRecoveryIndex(file, tenant)).rejects.toThrow("Invalid recovery index")
  } finally { await rm(root, { force: true, recursive: true }) }
})

it("rejects malformed, ambiguous or mismatched index entries before recovery", () => {
  for (const change of [
    { version: 2 }, { tenant: null }, { entries: [] }, { entries: [entry, entry] }, { entries: [null] },
    { entries: [entry, { ...entry, catalog: "b".repeat(64) + ".tvc" }] },
    { entries: [{ ...entry, capturedAt: "2026-01-01" }] }, { entries: [{ ...entry, catalog: "../" + entry.catalog }] },
    { destination: { ...location, format: "json" } }, { destination: { ...location, format: "other" } },
    { destination: { ...location, owner: "" } }, { destination: { ...location, prefix: "test/.." } },
  ]) expect(() => parseRecoveryIndex(JSON.stringify({ ...sample, ...change }), tenant)).toThrow()
})

it("keeps a legacy destination encrypted and allocates a different queue when changing its format", async () => {
  const store = memoryStore(), keys = new BackupKeys(store)
  const copies = new DesktopCopies({ store, keys, path: ":memory:", primary: () => "", account: () => "primary", allowed: () => true,
    source: () => async () => Buffer.alloc(0) })
  const legacy = { id: randomUUID(), location }
  store.set("copies." + tenant, JSON.stringify(legacy))
  expect(sameCopyLocation(location, { ...location, format: "encrypted" })).toBe(true)
  expect(() => copies.configure(tenant, location, legacy.id)).toThrow("recovery key")
  await expect(copies.review(tenant, "a".repeat(64) + ".json", "")).rejects.toThrow("Choose a recovery object")
  expect(copies.config(tenant)).toEqual(legacy)
  copies.configure(tenant, checkedS3({ ...location, format: "json" }), legacy.id)
  expect(copies.config(tenant)!.id).not.toBe(legacy.id)
  expect(JSON.parse(store.get("copies." + tenant)!)).not.toHaveProperty("id")
  await expect(copies.review(tenant, entry.catalog, "")).rejects.toThrow("Choose a recovery object")
})
