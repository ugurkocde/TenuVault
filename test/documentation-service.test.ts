import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inflateSync } from "node:zlib"
import JSZip from "jszip"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { type AuditSink, mainAuditSink, setMainAuditSink } from "../src/main/api/audit-sink"
import { documentationAction } from "../src/main/documentation/errors"
import { DocumentationService } from "../src/main/documentation/service"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { backupStoragePath } from "../src/shared/backup-storage"
import { localStorageAccountName } from "../src/shared/constants"
import type { Item } from "../src/shared/intune/registry"
import { PlanRequired, type Plan } from "../src/shared/plans"
import { fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"
import { pageStreams } from "./pdf-text"

const backupId = "backup-2026-12-10-120000"
const earlier = "backup-2026-12-09-120000"
const timestamp = "2026-12-10T12:05:00.000Z"
const snapshots = [
  { id: earlier, timestamp: "2026-12-09T12:05:00.000Z", owned: true, status: "Success" },
  { id: backupId, timestamp, owned: true, status: "Success" },
]
const request = { tenantId: TENANT_A, backupId, folders: ["Apps"] }
const batch = [TENANT_A, TENANT_B].map(tenantId => ({
  tenantId, start: "2026-12-10", end: "2026-12-11", frameworks: ["soc2"], includeActors: false,
}))
const secret = "PRIVATE_INSTALL_ARGUMENT"
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const stale = /preview the report again/i

function fixture(plan: Plan = "community", second: Plan = plan) {
  const dir = mkdtempSync(join(tmpdir(), "tv-documentation-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const api = vi.fn(async (path: string) => {
    expect(path).toBe("/api/list-backups")
    return Response.json({ backups: [{ id: backupId, owned: true, timestamp, status: "Success" }] })
  })
  const deps = fakeDeps({
    plans: { [TENANT_A]: plan, [TENANT_B]: second }, api,
    now: () => new Date("2026-12-27T13:00:00Z"),
  })
  const blobs = new Map<string, unknown>()
  function seed(tenant: string, id: string, displayName: string) {
    const origin = "https://" + localStorageAccountName(tenant) + ".blob.core.windows.net/"
    const item = { id: "app1", displayName, assignments: [], installCommandLine: secret }
    const meta = {
      BackupFolder: id, TenantId: tenant, Status: "Success",
      CompletedAt: id === earlier ? "2026-12-09T12:05:00.000Z" : timestamp,
      Items: { "Apps/app1": { file: "app1.json", hash: snapshotHash(item), sha256: sha(JSON.stringify(item)) } },
    }
    blobs.set(origin + backupStoragePath(id + "/metadata.json"), meta)
    blobs.set(origin + backupStoragePath(id + "/Apps/app1.json"), item)
    return meta
  }
  const meta = seed(TENANT_A, backupId, "Current app")
  seed(TENANT_B, backupId, "Other app")
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.searchParams.get("comp") === "list") return new Response("<EnumerationResults><Blobs/></EnumerationResults>")
    return blobs.has(url.href) ? Response.json(blobs.get(url.href)) : new Response(null, { status: 404 })
  })
  const destination = vi.fn(async (name: string): Promise<string | undefined> => join(dir, name))
  const service = new DocumentationService({
    deps, appStore: deps.store, encrypted: true, fetch: fetcher, destination,
    token: async () => { throw Error("Unexpected cloud token request") }, folder: async () => undefined,
  })
  const output = () => readFileSync(join(dir, destination.mock.lastCall![0]))
  return { service, deps, dir, destination, output, meta, seed, fetcher, api, blobs }
}

// Arimo is embedded with per-face glyph codes. Decode the visible text before checking redaction.
function pdfText(bytes: Buffer) {
  const source = bytes.toString("latin1")
  const object = (id: string) => source.split("\n" + id + " 0 obj\n")[1]!.split("endobj")[0]!
  const maps = new Map<string, Map<string, string>>()
  for (const [, font, id] of source.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const cmap = object(/\/ToUnicode (\d+) 0 R/.exec(object(id!))![1]!)
    const stream = inflateSync(Buffer.from(cmap.split("stream\n")[1]!, "latin1")).toString()
    maps.set(font!, new Map([...stream.matchAll(/<([\da-f]{4})><([\da-f]{4})>/gi)].map(m =>
      [m[1]!, String.fromCharCode(parseInt(m[2]!, 16))])))
  }
  return pageStreams(bytes).flatMap(page => [...page.matchAll(/BT\s+\/(F\d+) [^]*?<([\da-f]+)>\s*Tj/gi)].map(([, font, hex]) =>
    hex!.replace(/.{4}/g, glyph => maps.get(font!)!.get(glyph.toLowerCase()) ?? "�"))).join("\n")
}

async function docxText(bytes: Buffer) {
  return (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string")
}

describe("documentation service", () => {
  it.each(["pdf", "docx"] as const)("exports Community %s with only projected fields and consumes the ticket", async format => {
    const { service, output, destination } = fixture()
    const preview = await service.preview(request, randomUUID())
    expect(preview).toMatchObject({ partial: false, sections: [{ folder: "Apps", count: 1 }] })
    expect(JSON.stringify(preview)).not.toMatch(/Current app|PRIVATE_INSTALL_ARGUMENT/)
    expect(await service.save(preview.handle, format, false)).toMatchObject({ saved: true })
    const text = format === "pdf" ? pdfText(output()) : await docxText(output())
    expect(text).toContain("Current app")
    expect(text).not.toContain(secret)
    await expect(service.save(preview.handle, format, true)).rejects.toThrow(stale)
    expect(destination).toHaveBeenCalledOnce()
  })

  it("requires Pro to compare and renders both sides of the change", async () => {
    const input = { ...request, compareTo: earlier }
    const community = fixture()
    await expect(community.service.preview(input, randomUUID())).rejects.toThrow(PlanRequired)
    expect(community.fetcher).not.toHaveBeenCalled()
    const { seed, service, output } = fixture("pro")
    seed(TENANT_A, earlier, "Original app")
    const preview = await service.preview(input, randomUUID())
    expect(preview.sections).toMatchObject([{ folder: "comparison" }, { folder: "Apps", count: 1 }])
    await service.save(preview.handle, "docx", false)
    const xml = await docxText(output())
    expect(xml).toContain("Original app")
    expect(xml).toContain("Current app")
    expect(xml).not.toContain(secret)
  })

  it("requires acknowledgement for incomplete coverage before opening a dialog", async () => {
    const { service, destination, meta } = fixture()
    meta.Status = "CompletedWithWarnings"
    const preview = await service.preview(request, randomUUID())
    expect(preview.partial).toBe(true)
    await expect(service.save(preview.handle, "pdf", false)).rejects.toThrow(/coverage warnings/)
    expect(destination).not.toHaveBeenCalled()
    expect(await service.save(preview.handle, "docx", true)).toMatchObject({ saved: true })
  })

  it("refuses a signed-out profile before touching tenant data, including in a batch", async () => {
    const { service, deps, fetcher, api } = fixture("msp")
    deps.actor = id => id === TENANT_A ? { id, name: "Signed in" } : null
    await expect(service.evidenceBatch(batch, randomUUID())).rejects.toThrow(/connected tenant/)
    expect(api).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    deps.reads = () => true
    expect(await service.evidenceBatch(batch, randomUUID())).toHaveLength(2)
  })

  it("keeps upstream errors, invalid fields and private paths out of IPC errors", async () => {
    const { service } = fixture()
    await expect(documentationAction(() => service.preview({ ...request, [secret]: true }, randomUUID()))).rejects.toThrow("Check the tenant, source and report options.")
    await expect(documentationAction(() => { throw new Error(secret) })).rejects.toThrow(/^Unable to prepare the report/)
    await expect(documentationAction(() => { throw Object.assign(new Error(secret), { code: "ENOSPC" }) })).rejects.toThrow(/^There is not enough space/)
  })

  it("rejects foreign local storage and foreign backup metadata", async () => {
    const { service, deps, meta, fetcher } = fixture()
    const tenant = deps.tenant
    deps.tenant = id => ({ ...tenant(id)!, storageAccountName: localStorageAccountName(TENANT_B) })
    await expect(service.preview(request, randomUUID())).rejects.toThrow(/another tenant/)
    expect(fetcher).not.toHaveBeenCalled()
    deps.tenant = tenant
    meta.TenantId = TENANT_B
    await expect(service.preview(request, randomUUID())).rejects.toThrow(/ownership/)
  })

  it("rejects malformed or ambiguous requests before reading storage", async () => {
    const { service, fetcher, api } = fixture("msp")
    for (const fields of [{ backupId: "../bad" }, { compareTo: backupId }, { folders: ["Apps", "Apps"] }, { path: "/tmp" }]) {
      await expect(service.preview({ ...request, ...fields }, randomUUID())).rejects.toThrow()
    }
    await expect(service.preview(request, "bad")).rejects.toThrow()
    await expect(service.evidence({ ...batch[0], start: "2026-12-12" }, randomUUID())).rejects.toThrow()
    expect(() => service.evidenceBatch([batch[0], batch[0]], randomUUID())).toThrow()
    expect(fetcher).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
  })

  it("rejects incompatible formats before choosing a destination", async () => {
    const { service, destination } = fixture("msp")
    const doc = await service.preview(request, randomUUID())
    const evidence = await service.evidence(batch[0], randomUUID())
    await expect(service.save(doc.handle, "zip", true)).rejects.toThrow(/format/)
    await expect(service.save(evidence.handle, "pdf", true)).rejects.toThrow(/format/)
    expect(destination).not.toHaveBeenCalled()
  })

  it.each(["actor", "plan", "source", "expiry"] as const)("rechecks %s after the save dialog", async change => {
    const { service, deps, seed, destination, dir } = fixture("pro")
    const { handle } = await service.preview(request, randomUUID())
    destination.mockImplementationOnce(async name => {
      if (change === "actor") deps.actor = () => ({ id: "other", name: "Other" })
      if (change === "plan") deps.plan = async () => "community"
      if (change === "source") seed(TENANT_A, backupId, "Replaced app")
      if (change === "expiry") deps.now = () => new Date("2026-12-27T13:16:00Z")
      return join(dir, name)
    })
    await expect(service.save(handle, "docx", false)).rejects.toThrow(stale)
    expect(readdirSync(dir)).toEqual([])
    await expect(service.save(handle, "docx", false)).rejects.toThrow(stale)
    expect(destination).toHaveBeenCalledOnce()
  })

  it("invalidates only affected tickets and jobs, including a batch containing the changed tenant", async () => {
    const { service, output, destination, dir } = fixture("msp")
    const other = await service.preview({ ...request, tenantId: TENANT_B }, randomUUID())
    const pending = service.preview(request, randomUUID())
    const mixed = service.evidenceBatch(batch, randomUUID())
    service.clear(TENANT_B)
    await expect(mixed).rejects.toMatchObject({ name: "AbortError" })
    await expect(service.save(other.handle, "docx", true)).rejects.toThrow(stale)
    const { handle } = await pending
    service.clear(TENANT_B)
    destination.mockImplementationOnce(async name => {
      service.clear(TENANT_B)
      return join(dir, name)
    })
    await service.save(handle, "docx", true)
    expect(await docxText(output())).toContain("Current app")
  })

  it.each([TENANT_A, undefined, "invalid"])("blocks publication during save on account change %s", async changed => {
    const { service, destination, dir } = fixture()
    const { handle } = await service.preview(request, randomUUID())
    destination.mockImplementationOnce(async name => {
      service.clear(changed)
      return join(dir, name)
    })
    await expect(service.save(handle, "docx", true)).rejects.toMatchObject({ name: "AbortError" })
    expect(readdirSync(dir)).toEqual([])
  })

  it("cancels a running preview, discards a ticket and consumes a dismissed save", async () => {
    const { service, destination, dir } = fixture()
    const job = randomUUID()
    const running = service.preview(request, job)
    service.cancel(job)
    await expect(running).rejects.toMatchObject({ name: "AbortError" })
    const discarded = await service.preview(request, job)
    service.cancel(discarded.handle)
    await expect(service.save(discarded.handle, "pdf", false)).rejects.toThrow(stale)
    const { handle } = await service.preview(request, job)
    destination.mockResolvedValueOnce(undefined)
    expect(await service.save(handle, "pdf", false)).toEqual({ saved: false })
    await expect(service.save(handle, "pdf", false)).rejects.toThrow(stale)
    expect(readdirSync(dir)).toEqual([])
  })

  it("starts the historical processing timer after the dialog and still enforces preview expiry", async () => {
    const { service, deps, destination, dir, output } = fixture("pro")
    const { handle } = await service.preview(request, randomUUID())
    const timeout = vi.spyOn(AbortSignal, "timeout")
    onTestFinished(() => timeout.mockRestore())
    const opened = deps.now().getTime()
    destination.mockImplementationOnce(async name => {
      expect(timeout).not.toHaveBeenCalledWith(600_000)
      deps.now = () => new Date(opened + 11 * 60_000)
      return join(dir, name)
    })
    await service.save(handle, "docx", true)
    expect(timeout).toHaveBeenCalledWith(600_000)
    expect(await docxText(output())).toContain("Current app")
    const another = await service.preview(request, randomUUID())
    destination.mockImplementationOnce(async name => {
      deps.now = () => new Date(opened + 27 * 60_000)
      return join(dir, name)
    })
    await expect(service.save(another.handle, "pdf", true)).rejects.toThrow(stale)
  })

  it("prevents publication when a save is cancelled with the dialog open", async () => {
    const { service, destination, dir } = fixture()
    const { handle } = await service.preview(request, randomUUID())
    destination.mockImplementationOnce(async name => {
      service.cancel(handle)
      return join(dir, name)
    })
    await expect(service.save(handle, "pdf", false)).rejects.toMatchObject({ name: "AbortError" })
    expect(readdirSync(dir)).toEqual([])
  })

  it("authorizes the entire batch before reading any tenant history", async () => {
    const { service, api, fetcher } = fixture("msp", "pro")
    await expect(service.evidenceBatch(batch, randomUUID())).rejects.toThrow(PlanRequired)
    expect(api).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(["missing", "existing", "acknowledged"])("includes device losses with a %s tenant ledger without changing history", async mode => {
    const { service, deps, output } = fixture("msp")
    const gap = { id: "private-gap-id", source: "device", count: null, noticed: timestamp, range: null }
    deps.store.set("audit.gaps.device", JSON.stringify([gap]))
    deps.store.set("audit.gaps." + TENANT_B, JSON.stringify([{ ...gap, id: "other", count: 99 }]))
    if (mode === "existing") {
      deps.store.set("audit.gaps." + TENANT_A, JSON.stringify([{ ...gap, id: "local", source: "desktop", count: 3 }]))
    } else if (mode === "acknowledged") {
      deps.store.set("audit.gaps." + TENANT_A, JSON.stringify([{ ...gap, accepted: { by: secret, at: timestamp } }]))
    }
    const before = [...deps.store.values]
    const total = mode === "existing" ? 2 : 1
    const acknowledged = mode === "acknowledged"
    const warning = `${total} known recording gaps, including ${Number(acknowledged)} acknowledged.`
    const preview = await service.evidence(batch[0], randomUUID())
    expect(preview.sections.find(s => s.folder === "trail")?.warnings).toContain(warning)
    expect((await service.save(preview.handle, "zip", true)).saved).toBe(true)
    const zip = await JSZip.loadAsync(output())
    const coverage = await zip.file("coverage.json")!.async("string")
    const gaps = JSON.parse(coverage).audit.gaps
    expect(gaps).toHaveLength(total)
    expect(gaps).toContainEqual(expect.objectContaining({ source: "device", count: null, acceptedAt: acknowledged ? timestamp : null }))
    if (mode === "existing") expect(gaps).toContainEqual(expect.objectContaining({ source: "desktop", count: 3 }))
    expect(coverage).not.toContain(gap.id)
    expect(coverage).not.toContain(secret)
    expect(pdfText(await zip.file("summary.pdf")!.async("nodebuffer")).replace(/\s+/g, " ")).toContain(warning)
    expect([...deps.store.values]).toEqual(before)
  })

  it("keeps the preview queue count when pending events are delivered before saving", async () => {
    const { service, output, seed } = fixture("msp")
    const old = mainAuditSink()
    onTestFinished(() => setMainAuditSink(old))
    const pendingForTenant = vi.fn(() => 3)
    setMainAuditSink({ pendingForTenant } as unknown as AuditSink)
    const preview = await service.evidence(batch[0], randomUUID())
    expect(pendingForTenant).toHaveBeenCalledWith(TENANT_A)
    setMainAuditSink(undefined)
    expect((await service.save(preview.handle, "zip", true)).saved).toBe(true)
    const zip = await JSZip.loadAsync(output())
    expect(JSON.parse(await zip.file("coverage.json")!.async("string")).audit.pending).toBe(3)
    const second = await service.evidence(batch[0], randomUUID())
    seed(TENANT_A, backupId, "Changed before save")
    await expect(service.save(second.handle, "zip", true)).rejects.toThrow(stale)
  })

  it.each([false, true])("ignores coverage disclosures in Compare and evidence totals (camera setting changed %s)", async changed => {
    const { service, blobs, api, output } = fixture("msp")
    const folder = "DeviceConfigurations"
    api.mockImplementation(async () => Response.json({ backups: snapshots }))
    for (const row of snapshots) {
      const current = row.id === backupId
      const origin = "https://" + localStorageAccountName(TENANT_A) + ".blob.core.windows.net/"
      const policies: Item[] = [
        { id: "count", displayName: "Omitted count", assignments: [], existingProperty: null },
        { id: "inventory", displayName: "Inventory", assignments: [] },
        { id: "nullable", displayName: "Optional setting", assignments: [], ...(current && { cameraBlocked: null }) },
        { id: "collection", displayName: "Empty collection", assignments: [], omaSettings: current ? [] : null },
        { id: "version", displayName: "Blank version", assignments: [], osMinimumVersion: current ? "" : null },
        { id: "camera", displayName: "Camera policy", assignments: [], cameraBlocked: current && changed },
      ]
      const Items = Object.fromEntries(policies.map(item => {
        if (current) item.newGraphProperty = null
        const file = item.id + ".json"
        blobs.set(origin + backupStoragePath(row.id + "/" + folder + "/" + file), item)
        return [folder + "/" + item.id, { file, hash: snapshotHash(item), sha256: sha(JSON.stringify(item)) }]
      }))
      blobs.set(origin + backupStoragePath(row.id + "/metadata.json"), {
        BackupFolder: row.id, TenantId: TENANT_A, Status: row.status, CompletedAt: row.timestamp, Items,
      })
    }
    const comparison = await service.preview({ ...request, folders: [folder], compareTo: earlier }, randomUUID())
    expect(comparison.sections.find(s => s.folder === folder)).toMatchObject({ status: "complete", count: Number(changed) })
    await service.save(comparison.handle, "docx", false)
    const text = await docxText(output())
    expect(text).not.toMatch(/Top-level properties omitted|Inventory only|newGraphProperty/)
    expect(text.includes("Changed · Camera policy")).toBe(changed)
    const evidence = await service.evidence(batch[0], randomUUID())
    await service.save(evidence.handle, "zip", true)
    const zip = await JSZip.loadAsync(output())
    const report = JSON.parse(await zip.file("comparison.json")!.async("string"))
    expect(report.comparison).toContainEqual({ folder, status: "complete", changes: changed ? [expect.objectContaining({ change: "changed" })] : [] })
    expect(pdfText(await zip.file("summary.pdf")!.async("nodebuffer"))).toContain("changed: " + Number(changed))
  })

  it.each([false, true])("isolates real target changes from v1/v2 name resolution and reordered settings in DOCX and evidence ZIP (retargeted %s)", async retargeted => {
    const { service, blobs, api, output } = fixture("msp")
    const folder = "ConfigurationPolicies"
    const caFolder = "ConditionalAccessPolicies"
    const folders = [folder, caFolder]
    api.mockImplementation(async () => Response.json({ backups: snapshots }))
    const origin = "https://" + localStorageAccountName(TENANT_A) + ".blob.core.windows.net/"
    for (const row of snapshots) {
      const settings = ["alpha", "beta"].map((settingDefinitionId, value) => ({ settingDefinitionId, simpleSettingValue: { value } }))
      const group = "11111111-2222-4333-8444-555555555555"
      const groups = { version: 2, capturedAt: timestamp, groups: { [group]: {
        id: group, displayName: "Captured group", description: null, mailNickname: "captured",
        securityEnabled: true, mailEnabled: false, groupTypes: [], members: [],
      } } }
      const file = "assigned-groups.json"
      if (row.id === backupId) blobs.set(origin + backupStoragePath(row.id + "/" + file), groups)
      const groupId = retargeted && row.id === earlier ? "22222222-2222-4333-8444-555555555555" : group
      const assignments = [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId } }]
      const ca = { id: "ca", displayName: "Access", state: "enabled", conditions: {
        users: { includeUsers: ["All"] }, applications: { includeApplications: ["All"] },
        clientAppTypes: row.id === earlier ? ["browser", "other"] : ["other", "browser"],
      }, grantControls: { operator: "AND", builtInControls: row.id === earlier ? ["mfa", "compliantDevice"] : ["compliantDevice", "mfa"] } }
      blobs.set(origin + backupStoragePath(row.id + "/" + caFolder + "/ca.json"), ca)
      const item = { id: "p", name: "Policy", assignments, settingCount: 2, settings: row.id === earlier ? settings : settings.reverse() }
      blobs.set(origin + backupStoragePath(row.id + "/metadata.json"), {
        BackupFolder: row.id, TenantId: TENANT_A, Status: row.status, CompletedAt: row.timestamp,
        ...(row.id === backupId && { FormatVersion: 2, AssignedGroups: { file, count: 1, sha256: sha(JSON.stringify(groups)) } }),
        Items: {
          [folder + "/p"]: { file: "p.json", hash: snapshotHash(item), sha256: sha(JSON.stringify(item)) },
          [caFolder + "/ca"]: { file: "ca.json", hash: snapshotHash(ca), sha256: sha(JSON.stringify(ca)) },
        },
      })
      blobs.set(origin + backupStoragePath(row.id + "/" + folder + "/p.json"), item)
    }
    const report = await service.preview({ ...request, folders }, randomUUID())
    expect(JSON.stringify(report)).not.toContain("Captured group")
    await service.save(report.handle, "docx", false)
    expect(await docxText(output())).toContain("Include group · Captured group")
    const comparison = await service.preview({ ...request, folders, compareTo: earlier }, randomUUID())
    expect(comparison.sections.find(s => s.folder === folder)).toMatchObject({ count: Number(retargeted), status: "complete" })
    expect(comparison.sections.find(s => s.folder === caFolder)).toMatchObject({ count: 0, status: "complete" })
    await service.save(comparison.handle, "docx", false)
    const text = await docxText(output())
    expect(text).not.toContain("Changed · Access")
    expect(text.includes("Changed · Policy")).toBe(retargeted)
    expect(text.includes("Added · Include group · Captured group")).toBe(retargeted)
    expect(text).not.toContain("groupassignmenttarget")
    const evidence = await service.evidence(batch[0], randomUUID())
    await service.save(evidence.handle, "zip", true)
    const zip = await JSZip.loadAsync(output())
    const comparisonJson = await zip.file("comparison.json")!.async("string")
    expect(comparisonJson).not.toContain("Captured group")
    expect(JSON.parse(comparisonJson).comparison).toEqual(expect.arrayContaining([
      { folder, status: "complete", changes: retargeted ? [expect.objectContaining({ change: "changed" })] : [] },
      { folder: caFolder, status: "complete", changes: [] },
    ]))
  })

  it.each(["Αθήνα ΑΕ", "Банка ДСК", "株式会社", "İstanbul GmbH"])("preserves the original tenant name %s in evidence", async name => {
    const { service, deps, output } = fixture("msp")
    const tenant = deps.tenant(TENANT_A)!
    deps.tenant = () => ({ ...tenant, name })
    const preview = await service.evidence(batch[0], randomUUID())
    const fallback = name !== "İstanbul GmbH"
    expect(preview.warnings.some(w => w.includes("coverage.json"))).toBe(fallback)
    expect((await service.save(preview.handle, "zip", true)).saved).toBe(true)
    const zip = await JSZip.loadAsync(output())
    const summary = pdfText(await zip.file("summary.pdf")!.async("nodebuffer"))
    expect(summary).toContain(TENANT_A)
    expect(summary).toContain(fallback ? "Tenant name in coverage.json" : name)
    const coverage = JSON.parse(await zip.file("coverage.json")!.async("string"))
    expect(coverage).toMatchObject({ tenantId: TENANT_A, tenantName: name })
  })

  it("requires another preview even if both tenant names use the same PDF placeholder", async () => {
    const { service, deps, dir } = fixture("msp")
    const tenant = deps.tenant(TENANT_A)!
    deps.tenant = () => ({ ...tenant, name: "Αθήνα" })
    const preview = await service.evidence(batch[0], randomUUID())
    deps.tenant = () => ({ ...tenant, name: "Банка" })
    await expect(service.save(preview.handle, "zip", true)).rejects.toThrow(stale)
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(["legacy", "imported", "unavailable"])("omits a %s snapshot without losing independent evidence", async source => {
    const { service, deps, output, meta, blobs } = fixture("msp")
    if (source === "legacy") Reflect.deleteProperty(meta, "Items")
    if (source === "imported") Object.assign(meta, { Import: { source: "other" } })
    if (source === "unavailable") for (const path of blobs.keys()) if (path.endsWith("app1.json")) blobs.delete(path)
    deps.store.set("framework.workspace." + TENANT_A + ".cis-benchmarks", JSON.stringify({
      tenantId: TENANT_A, frameworkId: "cis-benchmarks",
      exceptions: [{ id: "exception", createdAt: timestamp, expiresOn: "2027-01-01" }],
    }))
    const preview = await service.evidence(batch[0], randomUUID())
    expect(preview.sections.find(s => s.folder === "configuration")?.warnings.join()).toContain("end backup could not be verified")
    expect((await service.save(preview.handle, "zip", true)).saved).toBe(true)
    const zip = await JSZip.loadAsync(output())
    const coverage = JSON.parse(await zip.file("coverage.json")!.async("string"))
    expect(coverage.excludedBoundaries).toEqual([{ position: "end", backupId, capturedAt: timestamp }])
    expect(JSON.parse(await zip.file("exceptions.json")!.async("string")).count).toBe(1)
    expect(JSON.parse(await zip.file("configuration.json")!.async("string")).count).toBe(0)
  })

  it("blocks damaged or foreign evidence boundaries even if other chapters have data", async () => {
    const { service, meta } = fixture("msp")
    meta.Items["Apps/app1"].sha256 = "0".repeat(64)
    await expect(service.evidence(batch[0], randomUUID())).rejects.toThrow(/read or verified/)
    Object.assign(meta, { TenantId: TENANT_B, Import: {} })
    await expect(service.evidence(batch[0], randomUUID())).rejects.toThrow(/ownership/)
  })

  it("exports separate evidence archives with verifiable manifests for both eligible tenants", async () => {
    const { service, output } = fixture("msp")
    const previews = await service.evidenceBatch(batch, randomUUID())
    expect(previews).toHaveLength(2)
    for (const [i, preview] of previews.entries()) {
      const tenantId = batch[i]!.tenantId
      const other = batch[1 - i]!.tenantId
      expect(preview).toMatchObject({ partial: true, backupId })
      const result = await service.save(preview.handle, "zip", true)
      expect(result.saved).toBe(true)
      const zip = await JSZip.loadAsync(output())
      const manifest = await zip.file("manifest.json")!.async("string")
      expect(sha(manifest)).toBe(result.digest)
      const inventory = JSON.parse(manifest)
      expect(inventory.tenantId).toBe(tenantId)
      expect(inventory.files.map((file: { path: string }) => file.path).sort())
        .toEqual(Object.keys(zip.files).filter(path => path !== "manifest.json").sort())
      expect(JSON.parse(await zip.file("coverage.json")!.async("string"))).toMatchObject({ tenantId, partial: true, includeActors: false })
      expect(JSON.parse(await zip.file("runs.json")!.async("string")).rows).toMatchObject([{ id: backupId }])
      const summary = pdfText(await zip.file("summary.pdf")!.async("nodebuffer"))
      expect(summary).toContain(tenantId)
      expect(summary).not.toContain(other)
      expect(summary).not.toContain(secret)
      for (const file of inventory.files) {
        const bytes = await zip.file(file.path)!.async("nodebuffer")
        expect(file).toMatchObject({ bytes: bytes.length, sha256: sha(bytes) })
        if (file.path.endsWith(".json")) {
          expect(JSON.parse(bytes.toString()).tenantId).toBe(tenantId)
          expect(bytes.toString()).not.toContain(other)
          expect(bytes.toString()).not.toContain(secret)
        }
      }
    }
  })
})
