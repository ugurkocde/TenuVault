import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import type { DocumentStorage } from "../src/shared/documentation"
import type { Item } from "../src/shared/intune/registry"
import { readDocument } from "../src/main/documentation/reader"

const project = vi.hoisted(() => vi.fn(async ({ snapshots }: { snapshots: Map<string, Item[]>; groupNames: Map<string, string> }) => ({
  catalogHash: "catalog",
  sections: [...snapshots].map(([folder, items]) => ({
    folder, label: folder, status: "complete", warnings: [],
    items: items.map(item => ({ id: item.id, name: item.displayName, assignments: [], fields: [] })),
  })),
})))
vi.mock("../src/main/documentation/projection", () => ({ projectSections: project }))

const backup = "backup-2026-12-10-120000"
const large = "backup-large-2026-12-10-120000"
const capturedAt = "2026-12-10T12:05:00.000Z"
const now = "2026-12-27T13:00:00.000Z"
const folder = "ConfigurationPolicies"
const ca = "ConditionalAccessPolicies"
const group = "aaaa1111-1111-1111-1111-111111111111"
const item = { id: "p1", displayName: "Original", raw: "SECRET" }
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const entry = (value: Item) => ({ file: `${value.id}.json`, hash: snapshotHash(value), sha256: sha(value) })

function fixture() {
  const meta: Record<string, any> = {
    BackupFolder: backup, TenantId: "tenant", Status: "Success", CompletedAt: capturedAt,
    RunId: "run", Items: { [`${folder}/p1`]: entry(item) },
  }
  const blobs = new Map<string, unknown>([[`${backup}/metadata.json`, meta], [`${backup}/${folder}/p1.json`, item]])
  const controller = new AbortController()
  const storage: DocumentStorage = {
    tenantId: "tenant", tenantName: "Example", storageAccountName: "shared", signal: controller.signal,
    read: vi.fn(async path => blobs.has(path) ? Response.json(blobs.get(path)) : new Response(null, { status: 404 })),
    list: vi.fn(async () => [...blobs.keys()]),
  }
  const run = (folders?: string[], id = backup) => readDocument(storage, id, folders, now, "1")
  return { meta, blobs, storage, run, controller }
}

describe("historical document reader", () => {
  it("uses only the selected inventory and separates capture and generation", async () => {
    const { meta, blobs, storage, run } = fixture()
    meta.Items["Apps/a"] = entry({ id: "a" })
    blobs.set(`${backup}/${folder}/extra.json`, { id: "unlisted" })
    const doc = await run([folder])
    expect(doc).toMatchObject({ capturedAt, generatedAt: now, catalogHash: "catalog", sections: [{ status: "complete", items: [{ name: "Original" }] }] })
    expect(JSON.stringify(doc)).not.toContain("SECRET")
    expect(storage.list).not.toHaveBeenCalled()
    expect(storage.read).toHaveBeenCalledTimes(2)
  })

  it.each([{ TenantId: "other" }, { TenantId: undefined }, { RunStatus: "Cancelled" }, { Status: "Failed" },
    { Status: "InProgress" }, { Status: undefined }, { BackupFolder: large }, { Items: [] },
    { Items: { [`${folder}/p1`]: { ...entry(item), file: "../a.json" } } },
    { Items: { [`${folder}/p1`]: entry(item), [`${folder}/p2`]: entry(item) } }])("refuses unsafe source %j", async fields => {
    const { meta, run } = fixture()
    Object.assign(meta, fields)
    await expect(run()).rejects.toThrow()
  })

  it("never tries an invalid path, and redacts transport and cancellation errors", async () => {
    const { run, storage, controller } = fixture()
    await expect(run(undefined, "../bad")).rejects.toThrow()
    expect(storage.read).not.toHaveBeenCalled()
    vi.mocked(storage.read).mockRejectedValue(new Error("SECRET"))
    await expect(run()).rejects.toThrow(/^((?!SECRET).)*$/)
    controller.abort(new Error("SECRET"))
    await expect(run()).rejects.toMatchObject({ name: "AbortError" })
  })

  it("distinguishes confirmed empty, denied, excluded, missing and damaged items", async () => {
    const { meta, run, blobs } = fixture()
    meta.Scope = { Included: [folder, ca], Excluded: ["Apps"] }
    meta.Outcomes = [{ Folder: folder, Outcome: "saved", Saved: 1 }, { Folder: ca, Outcome: "saved", Saved: 0 },
      { Folder: "NamedLocations", Outcome: "skipped", Cause: "permission", Reason: "SECRET" }]
    blobs.set(`${backup}/${folder}/p1.json`, { ...item, displayName: "Changed" })
    const doc = await run([folder, ca, "NamedLocations", "Apps", "DeviceConfigurations"])
    expect(doc.sections.map(s => s.status)).toEqual(["unavailable", "complete", "unavailable", "excluded", "unavailable"])
    expect(doc.warnings.join()).toMatch(/omitted/)
    expect(doc.warnings.join()).toMatch(/denied/)
    expect(JSON.stringify(doc)).not.toContain("SECRET")
    await expect(run([folder])).rejects.toThrow(/No usable/)
  })

  it("omits a single mismatched fingerprint with both section and cover warnings", async () => {
    const { meta, run, blobs } = fixture()
    meta.Items[`${folder}/bad`] = { file: "bad.json", hash: snapshotHash({ id: "bad" }) }
    blobs.set(`${backup}/${folder}/bad.json`, { id: "bad", displayName: "SECRET" })
    const doc = await run()
    expect(doc.sections[0]?.status).toBe("partial")
    expect(doc.sections[0]?.items).toHaveLength(1)
    expect(doc.sections[0]?.warnings.join()).toMatch(/omitted/)
    expect(doc.warnings.join()).toMatch(/omitted/)
    expect(JSON.stringify(doc)).not.toContain("SECRET")
  })

  it("labels imported and legacy inventory and rejects unsafe enumeration", async () => {
    const { meta, storage, run } = fixture()
    delete meta.Items
    meta.Import = { provenance: "SECRET" }
    const doc = await run()
    expect(doc.warnings.join()).toMatch(/Legacy/)
    expect(doc.warnings.join()).toMatch(/Imported/)
    vi.mocked(storage.list).mockResolvedValue([`${backup}/../other.json`])
    await expect(run()).rejects.toThrow()
  })

  it("only joins a declared group file after verifying its bytes and count", async () => {
    const { meta, run, blobs } = fixture()
    const file = "assigned-groups.json"
    const data = { version: 2, capturedAt, groups: { [group]: {
      id: group, displayName: "Historical", description: null, mailNickname: "example",
      securityEnabled: true, mailEnabled: false, groupTypes: [], members: [],
    } } }
    blobs.set(`${backup}/${file}`, data)
    await run()
    expect(project.mock.lastCall?.[0].groupNames.size).toBe(0)
    meta.FormatVersion = 2
    meta.AssignedGroups = { file, count: 1, sha256: sha(data) }
    await run()
    expect(project.mock.lastCall?.[0].groupNames.get(group)).toBe("Historical")
    meta.AssignedGroups.count = 2
    await expect(run()).rejects.toThrow()
    meta.AssignedGroups.count = 1
    meta.AssignedGroups.sha256 = "bad"
    await expect(run()).rejects.toThrow()
  })

  it("projects same-run filter and location references outside the selection", async () => {
    const { meta, run, blobs } = fixture()
    for (const name of [ca, "AssignmentFilters", "NamedLocations", "AuthenticationStrengths", "TermsOfUseAgreements", "AuthenticationContexts"]) {
      const row = { id: name, displayName: "Historical" }
      meta.Items[`${name}/${name}`] = entry(row)
      blobs.set(`${backup}/${name}/${name}.json`, row)
    }
    const doc = await run([folder, ca])
    expect(doc.sections.map(s => s.folder)).toEqual([folder, ca])
    expect([...project.mock.lastCall![0].snapshots.keys()]).toEqual(expect.arrayContaining(["AssignmentFilters", "NamedLocations", "AuthenticationStrengths", "TermsOfUseAgreements", "AuthenticationContexts"]))
  })

  it("bounds standalone large inventories and labels the truncation", async () => {
    const { blobs, run, storage } = fixture()
    const rows = Array.from({ length: 501 }, (_, i) => ({ id: String(1000 + i) }))
    const path = "_index/Groups/000000.json"
    blobs.set(`${large}/metadata.json`, {
      BackupFolder: large, TenantId: "tenant", Status: "Success", Items: {},
      LargeItems: { Groups: { version: 1, count: rows.length, shards: 1, complete: true } },
    })
    blobs.set(`${large}/${path}`, rows.map(row => ({ ...row, ...entry(row) })))
    for (const row of rows) blobs.set(`${large}/Groups/${row.id}.json`, row)
    const doc = await run(["Groups"], large)
    expect(doc.sections[0]?.items).toHaveLength(500)
    expect(doc.sections[0]?.status).toBe("partial")
    expect(doc.warnings.join()).toMatch(/limit/)
    expect(storage.read).not.toHaveBeenCalledWith(`${large}/Groups/1500.json`)
  })

  it("binds a split run in both directions and reads only referenced directory objects", async () => {
    const { meta, run, blobs, storage } = fixture()
    meta.CompanionBackup = large
    const policy = { id: "ca", conditions: { users: { excludeGroups: [group] } } }
    meta.Items[`${ca}/ca`] = entry(policy)
    blobs.set(`${backup}/${ca}/ca.json`, policy)
    const record = { TenantId: "tenant", RunId: "run", BackupFolder: backup, RunStatus: "Success" }
    blobs.set(`${backup}/run-status.json`, record)
    const target = { id: group, displayName: "Historical" }
    const shard = [{ id: "a", ...entry({ id: "a" }) }, { id: group, ...entry(target) }]
    const path = "_index/Groups/000000.json"
    const other = { BackupFolder: large, TenantId: "tenant", RunId: "run", Status: "Success", CompanionBackup: backup, Items: {},
      LargeItems: { Groups: { version: 1, count: 2, shards: 1, complete: true } }, LargeIndexHashes: { [path]: sha(shard) } }
    blobs.set(`${large}/metadata.json`, other)
    blobs.set(`${large}/${path}`, shard)
    blobs.set(`${large}/Groups/${group}.json`, target)
    for (const id of [backup, large]) {
      const doc = await run([ca], id)
      expect(doc.sections.map(s => s.folder)).toEqual([ca])
      expect(project.mock.lastCall?.[0].snapshots.get("Groups")).toEqual([target])
    }
    expect(storage.read).not.toHaveBeenCalledWith(`${large}/Groups/a.json`)
    record.RunId = "foreign"
    await expect(run()).rejects.toThrow()
    record.RunId = "run"
    other.RunId = "foreign"
    await expect(run()).rejects.toThrow()
    other.RunId = "run"
    other.LargeIndexHashes[path] = "bad"
    await expect(run()).rejects.toThrow()
  })
})
