import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { digestOf, inspectFolder, outsideBackups, publishDocument, recoverStaging, removeGenerated } from "../src/main/documentation/files"
import { renderDocument } from "../src/main/documentation/render"
import { DocumentationScheduler } from "../src/main/documentation/scheduler"
import type { FeatureDeps } from "../src/main/features/deps"
import type { KeyValueStore } from "../src/main/storage/secure-store"
import type { DocumentRule, TenantDocument } from "../src/shared/documentation"

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>()
  return { ...fs, link: vi.fn(fs.link), unlink: vi.fn(fs.unlink), lstat: vi.fn(fs.lstat) }
})
vi.mock("../src/main/documentation/render", () => ({ renderDocument: vi.fn() }))

const tenant = "11111111-2222-4333-8444-555555555555"
const rule: DocumentRule = { enabled: true, format: "pdf", keep: 12, cadence: "each" }
const pdf = Buffer.from("%PDF-synthetic")
let root: string
let folder: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "tv-doc-")))
  folder = join(root, "reports")
  await mkdir(folder)
  vi.mocked(renderDocument).mockReset().mockResolvedValue(pdf)
})

afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function backup(day: string) {
  return { id: "backup-" + day + "-120000", timestamp: day + "T12:00:00.000Z", runId: day,
    owned: true, type: "scheduled", status: "success" }
}
const saturday = backup("2026-01-31")
const sunday = backup("2026-02-01")
const monday = backup("2026-02-02")

function setup() {
  const values = new Map<string, string>()
  const store: KeyValueStore = {
    get: key => values.get(key) ?? null,
    set: (key, value) => { values.set(key, value) },
    delete: key => { values.delete(key) },
  }
  const backups: ReturnType<typeof backup>[] = []
  const api = vi.fn(async () => Response.json({ backups }))
  let now = new Date("2026-01-01T00:00:00Z")
  const deps = { tenant: () => ({ tenantId: tenant }), api, now: () => now } as unknown as FeatureDeps
  const choose = vi.fn(async (): Promise<string | undefined> => folder)
  const authorize = vi.fn(async () => "account")
  const read = vi.fn(async (tenantId: string, backupId: string): Promise<TenantDocument> => ({
    tenantId, tenantName: "Example", backupId, version: "1", generatedAt: now.toISOString(),
    capturedAt: backups.find(row => row.id === backupId)!.timestamp, warnings: [],
    sections: [{ folder: "Apps", label: "Apps", status: "complete", warnings: [], items: [] }],
  }))
  const restart = () => new DocumentationScheduler({ deps, store, choose, authorize, read })
  const scheduler = restart()
  async function enable(options: Partial<DocumentRule> = {}) {
    await scheduler.configure(tenant, { ...rule, ...options })
    now = new Date("2026-03-01T00:00:00Z")
  }
  return { scheduler, restart, enable, backups, api, choose, authorize, read, values }
}

describe("scheduled documentation", () => {
  it("requires opt-in, respects folder cancellation, and stops after disabling", async () => {
    const { scheduler, backups, choose, api, enable } = setup()
    backups.push(saturday)
    expect(scheduler.status(tenant).enabled).toBe(false)
    await scheduler.reconcile(tenant)
    choose.mockResolvedValueOnce(undefined)
    expect((await scheduler.configure(tenant, rule)).enabled).toBe(false)
    await scheduler.reconcile(tenant)
    await enable()
    const previous = scheduler.status(tenant)
    choose.mockResolvedValueOnce(undefined)
    expect(await scheduler.configure(tenant, { ...rule, keep: 1 })).toEqual(previous)
    await scheduler.configure(tenant, { ...rule, enabled: false })
    await scheduler.reconcile(tenant)
    expect(api).not.toHaveBeenCalled()
    expect(await readdir(folder)).toEqual([])
  })

  it("selects only owned, successful scheduled runs within the enabled period", async () => {
    const { scheduler, enable, backups, read, api } = setup()
    await enable()
    backups.push(backup("2025-12-31"), { ...backup("2026-01-02"), owned: false },
      { ...backup("2026-01-03"), type: "manual" }, { ...backup("2026-01-04"), status: "failed" },
      { ...backup("2026-01-05"), status: "partial" }, saturday, backup("2026-04-01"))
    await scheduler.reconcile(tenant)
    expect(api).toHaveBeenCalledWith("/api/list-backups", tenant, { summary: true })
    expect(read.mock.calls.map(call => call[1])).toEqual([saturday.id])
    expect(await readdir(folder)).toHaveLength(1)
  })

  it.each([
    ["each", [saturday.id, sunday.id, monday.id]],
    ["weekly", [saturday.id, monday.id]],
    ["monthly", [saturday.id, sunday.id]],
  ] as const)("deduplicates %s across concurrent notifications and restart", async (cadence, expected) => {
    const { scheduler, restart, enable, backups, read } = setup()
    await enable({ cadence })
    backups.push(sunday, saturday)
    await Promise.all([scheduler.reconcile(tenant), scheduler.reconcile(tenant)])
    backups.push(monday, { ...backup("2026-02-03"), runId: monday.runId })
    await restart().reconcile(tenant)
    await restart().reconcile(tenant)
    expect(read.mock.calls.map(call => call[1])).toEqual(expected)
    expect(await readdir(folder)).toHaveLength(expected.length)
  })

  it("rechecks authorization after rendering and removes the staged file on revocation", async () => {
    const { scheduler, enable, backups, authorize } = setup()
    await enable()
    backups.push(saturday)
    vi.mocked(renderDocument).mockImplementationOnce(async () => {
      authorize.mockRejectedValue(new Error("Plan revoked"))
      return pdf
    })
    await scheduler.reconcile(tenant)
    expect(renderDocument).toHaveBeenCalledOnce()
    expect(scheduler.status(tenant).last?.outcome).toBe("failed")
    expect(await readdir(folder)).toEqual([])
  })

  it("refuses a replacement folder and retries when the original destination returns", async () => {
    const { scheduler, enable, backups, restart } = setup()
    await enable()
    backups.push(saturday)
    const offline = join(root, "offline")
    await rename(folder, offline)
    await scheduler.reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("failed")
    await mkdir(folder)
    await scheduler.reconcile(tenant)
    await scheduler.reconcile(tenant)
    expect(await readdir(folder)).toEqual([])
    await rm(folder, { recursive: true })
    await rename(offline, folder)
    const resumed = restart()
    await resumed.reconcile(tenant)
    expect(await readdir(folder)).toEqual([])
    await resumed.reconcile(tenant, true)
    expect(resumed.status(tenant).last?.outcome).toBe("saved")
    expect(await readdir(folder)).toHaveLength(1)
  })

  it("leaves the cadence slot available after a partial document", async () => {
    const { scheduler, enable, backups, read } = setup()
    await enable({ cadence: "weekly" })
    backups.push(saturday)
    const complete = read.getMockImplementation()!
    read.mockImplementation(async (id, backupId) => {
      const doc = await complete(id, backupId)
      if (backupId === saturday.id) doc.sections[0]!.status = "partial"
      return doc
    })
    await scheduler.reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("skipped")
    expect(await readdir(folder)).toEqual([])
    backups.push(sunday)
    await scheduler.reconcile(tenant)
    expect(renderDocument).toHaveBeenCalledOnce()
    expect(vi.mocked(renderDocument).mock.calls[0]![0].backupId).toBe(sunday.id)
    expect(await readdir(folder)).toHaveLength(1)
  })

  it("does not starve a newer successful run behind an incomplete backlog", async () => {
    const { scheduler, enable, backups, read } = setup()
    await enable()
    const complete = read.getMockImplementation()!
    read.mockImplementation(async (id, backupId) => {
      const doc = await complete(id, backupId)
      if (backupId !== monday.id) doc.warnings.push("Incomplete")
      return doc
    })
    for (let i = 1; i <= 31; i++) backups.push(backup("2026-01-" + String(i).padStart(2, "0")))
    backups.push(sunday, monday)
    await scheduler.reconcile(tenant)
    await scheduler.reconcile(tenant)
    expect(read).toHaveBeenCalledTimes(33)
    expect(await readdir(folder)).toHaveLength(1)
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
  })

  it("clears earlier failures in a satisfied weekly slot", async () => {
    const { scheduler, enable, backups, read } = setup()
    await enable({ cadence: "weekly" })
    backups.push(saturday, sunday)
    read.mockRejectedValueOnce(new Error("Unavailable"))
    await scheduler.reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
    await scheduler.reconcile(tenant)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("shows a warning once and saves a real PDF for the next eligible backup in the same week", async () => {
    const { scheduler, restart, enable, backups, read } = setup()
    await enable({ cadence: "weekly" })
    backups.push({ ...saturday, status: "CompletedWithWarnings" })
    await scheduler.reconcile(tenant, false, saturday.id)
    expect(scheduler.status(tenant).last).toMatchObject({ outcome: "skipped", message: expect.stringMatching(/completed with warnings/) })
    expect(read).not.toHaveBeenCalled()
    const actual = await vi.importActual<typeof import("../src/main/documentation/render")>("../src/main/documentation/render")
    vi.mocked(renderDocument).mockImplementationOnce(actual.renderDocument)
    backups.push(sunday)
    await restart().reconcile(tenant)
    expect(read).toHaveBeenCalledOnce()
    const [name] = await readdir(folder)
    const bytes = await readFile(join(folder, name!))
    expect(bytes.toString("ascii", 0, 5)).toBe("%PDF-")
    expect(bytes.toString("ascii").trimEnd()).toMatch(/%%EOF$/)
    expect(scheduler.status(tenant).last).toMatchObject({ outcome: "saved", message: name })
  })

  it("retires missing failures and notifications only after complete discovery", async () => {
    const { scheduler, enable, backups, read, api, values, restart } = setup()
    await enable()
    backups.push(saturday)
    read.mockRejectedValueOnce(new Error("Unavailable"))
    await scheduler.reconcile(tenant)
    backups.pop()
    const ledger = () => JSON.parse([...values.values()][0]!)
    api.mockResolvedValueOnce(Response.json({ backups, unresolved: true }))
    await restart().reconcile(tenant, false, sunday.id)
    expect(ledger()).toMatchObject({ failed: [{ id: saturday.id }], pending: [sunday.id] })
    await restart().reconcile(tenant)
    expect(ledger()).toMatchObject({ failed: [], pending: [], last: { outcome: "skipped", message: expect.stringMatching(/retention/) } })
    backups.push(monday)
    await restart().reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
    expect(await readdir(folder)).toHaveLength(1)
  })

  it("disables an unreadable saved rule without loading it", async () => {
    const { scheduler, enable, values } = setup()
    await enable()
    values.set([...values.keys()][0]!, "{")
    expect(() => scheduler.status(tenant)).toThrow()
    await scheduler.configure(tenant, { ...rule, enabled: false })
    expect(values.size).toBe(0)
    expect(scheduler.status(tenant).enabled).toBe(false)
  })

  it("keeps a missing completion visible after restart and retries when available", async () => {
    const { scheduler, restart, enable, backups } = setup()
    await enable()
    await scheduler.reconcile(tenant, false, monday.id)
    expect(scheduler.status(tenant).last?.outcome).toBe("skipped")
    backups.push(monday)
    await restart().reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
  })

  it("keeps an unpublished source pending across incomplete scans and publishes it once when it returns", async () => {
    const { scheduler, enable, backups, api, read, restart, values } = setup()
    await enable()
    const [key, json] = [...values][0]!
    const state = JSON.parse(json)
    state.publishing = { id: monday.id, name: "TenuVault-" + tenant + "-20260202T120000Z-0123456789abcdef0123.pdf",
      digest: digestOf(pdf), bucket: monday.runId }
    values.set(key, JSON.stringify(state))
    for (let scan = 0; scan < 2; scan++) {
      api.mockResolvedValueOnce(Response.json({ backups, unresolved: true }))
      await restart().reconcile(tenant)
      const ledger = JSON.parse(values.get(key)!)
      expect(ledger.pending).toEqual([monday.id])
      expect(ledger.publishing).toBeUndefined()
    }
    backups.push(monday)
    await restart().reconcile(tenant)
    await restart().reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
    expect(read).toHaveBeenCalledOnce()
    expect(await readdir(folder)).toHaveLength(1)
  })

  it("recognizes the published bytes after interruption before recording success", async () => {
    const { scheduler, enable, backups, read, restart, values } = setup()
    await enable()
    backups.push(monday)
    await scheduler.reconcile(tenant)
    const [key, json] = [...values][0]!
    const state = JSON.parse(json)
    state.publishing = { ...state.files.pop(), bucket: state.done.pop(), id: monday.id }
    state.pending = [monday.id]
    state.failed = [{ id: monday.id, attempts: 1, bucket: monday.runId }]
    backups.pop()
    delete state.last
    values.set(key, JSON.stringify(state))
    await restart().reconcile(tenant)
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
    expect(read).toHaveBeenCalledOnce()
    expect(await readdir(folder)).toHaveLength(1)
    scheduler.remove(tenant)
    expect(scheduler.status(tenant).enabled).toBe(false)
    expect(await readdir(folder)).toHaveLength(1)
  })

  it("keeps all generated files when retention is zero", async () => {
    const { scheduler, restart, enable, backups } = setup()
    await enable({ keep: 0 })
    backups.push(saturday, sunday)
    await scheduler.reconcile(tenant)
    backups.push(monday)
    await restart().reconcile(tenant)
    expect(await readdir(folder)).toHaveLength(3)
  })

  it("keeps the newest capture when an older report succeeds on retry", async () => {
    const { scheduler, enable, backups, read, restart } = setup()
    await enable({ keep: 1 })
    backups.push(sunday, monday)
    read.mockRejectedValueOnce(new Error("Unavailable"))
    await scheduler.reconcile(tenant)
    const newest = await readdir(folder)
    expect(newest).toEqual([expect.stringContaining("20260202T120000Z")])
    await restart().reconcile(tenant)
    expect(read.mock.calls.map(call => call[1])).toEqual([sunday.id, monday.id, sunday.id])
    expect(scheduler.status(tenant).last?.outcome).toBe("saved")
    expect(await readdir(folder)).toEqual(newest)
  })

  it("prunes a saved ledger by capture date after a late backup and a lower retention limit", async () => {
    const { scheduler, enable, backups, restart } = setup()
    await enable()
    backups.push(monday)
    await scheduler.reconcile(tenant)
    backups.push(sunday)
    await scheduler.reconcile(tenant)
    expect(await readdir(folder)).toHaveLength(2)
    await scheduler.configure(tenant, { ...rule, keep: 1 })
    await restart().reconcile(tenant)
    expect(await readdir(folder)).toEqual([expect.stringContaining("20260202T120000Z")])
  })

  it("persists new saves behind a blocked deletion and resumes after the old file disappears", async () => {
    const { scheduler, enable, backups, values, restart, read } = setup()
    await enable({ keep: 1 })
    backups.push(saturday)
    await scheduler.reconcile(tenant)
    const first = join(folder, (await readdir(folder))[0]!)
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(unlink).mockImplementation(async path => {
      if (path === first) throw new Error("Busy")
      await fs.unlink(path)
    })
    try {
      backups.push(sunday, monday)
      await scheduler.reconcile(tenant)
      expect(scheduler.status(tenant).last?.outcome).toBe("saved")
      expect(JSON.parse([...values.values()][0]!).files).toHaveLength(3)
    } finally { vi.mocked(unlink).mockReset() }
    await unlink(first)
    await restart().reconcile(tenant)
    expect(await readdir(folder)).toEqual([expect.stringContaining("20260202T120000Z")])
    expect(JSON.parse([...values.values()][0]!).files).toHaveLength(1)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it.each(["lstat", "unlink"])("retries the entire outstanding batch after a transient %s error and restart", async operation => {
    const { scheduler, enable, backups, values, restart, read } = setup()
    await enable()
    backups.push(saturday, sunday, monday)
    await scheduler.reconcile(tenant)
    const names = (await readdir(folder)).sort()
    await scheduler.configure(tenant, { ...rule, keep: 1 })
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const denied = Object.assign(new Error("Busy"), { code: "EACCES" })
    if (operation === "unlink") vi.mocked(unlink).mockRejectedValueOnce(denied)
    else vi.mocked(lstat).mockImplementation((async (...args: Parameters<typeof lstat>) => {
      if (args[0] === join(folder, names[0]!)) throw denied
      return fs.lstat(...args)
    }) as typeof lstat)
    try {
      await restart().reconcile(tenant)
      expect(scheduler.status(tenant).warnings).toContainEqual(expect.stringMatching(/could not be removed/))
      expect(JSON.parse([...values.values()][0]!).files.map((entry: { name: string }) => entry.name)).toEqual(names)
      expect((await readdir(folder)).sort()).toEqual(names)
    } finally { vi.mocked(lstat).mockReset() }
    await restart().reconcile(tenant)
    expect(await readdir(folder)).toEqual([names[2]])
    expect(scheduler.status(tenant).warnings).toEqual([])
    expect(read).toHaveBeenCalledTimes(3)
  })

  it("keeps a successful save visible across incomplete listings and clears the warning on recovery", async () => {
    const { scheduler, enable, backups, api, restart } = setup()
    await enable()
    backups.push(monday)
    for (let scan = 0; scan < 2; scan++) {
      api.mockResolvedValueOnce(Response.json({ backups, unresolved: true }))
      await restart().reconcile(tenant)
      expect(scheduler.status(tenant)).toMatchObject({
        last: { outcome: "saved", message: (await readdir(folder))[0] },
        warnings: [expect.stringMatching(/history could not be read/)],
      })
    }
    await restart().reconcile(tenant)
    expect(scheduler.status(tenant)).toMatchObject({ warnings: [], last: { outcome: "saved" } })
  })

  it("refuses a destination without hard links and cleans the probe without replacing the schedule", async () => {
    const { scheduler, enable } = setup()
    await enable()
    const previous = scheduler.status(tenant)
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("Unsupported"), { code: "ENOTSUP" }))
    await expect(scheduler.configure(tenant, { ...rule, keep: 1 })).rejects.toThrow(/different local folder.*hard links/)
    expect(await readdir(folder)).toEqual([])
    expect(scheduler.status(tenant)).toEqual(previous)
  })

  it("never deletes a colliding probe target", async () => {
    const { scheduler } = setup()
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(link).mockImplementationOnce(async (source, target) => {
      await writeFile(target, "unrelated")
      await fs.link(source, target)
    })
    await expect(scheduler.configure(tenant, rule)).rejects.toThrow(/different local folder/)
    const names = await readdir(folder)
    expect(names).toHaveLength(1)
    expect(await readFile(join(folder, names[0]!), "utf8")).toBe("unrelated")
    expect(scheduler.status(tenant).enabled).toBe(false)
  })

  it("prunes only unchanged files in the ledger", async () => {
    const { scheduler, enable, backups } = setup()
    await enable({ keep: 1 })
    backups.push(saturday)
    await scheduler.reconcile(tenant)
    const first = (await readdir(folder))[0]!
    const unrelated = "TenuVault-" + tenant + "-20260101T120000Z-0123456789abcdef0123.pdf"
    await writeFile(join(folder, first), "%PDF-user edit")
    await writeFile(join(folder, unrelated), pdf)
    backups.push(sunday)
    await scheduler.reconcile(tenant)
    const second = (await readdir(folder)).find(name => name !== first && name !== unrelated)!
    expect(await readFile(join(folder, second))).toEqual(pdf)
    backups.push(monday)
    await scheduler.reconcile(tenant)
    const remaining = await readdir(folder)
    expect(remaining).toHaveLength(3)
    expect(remaining).not.toContain(second)
    expect(remaining).toContainEqual(expect.stringContaining("20260202T120000Z"))
    expect(await readFile(join(folder, first), "utf8")).toBe("%PDF-user edit")
    expect(await readFile(join(folder, unrelated))).toEqual(pdf)
  })
})

describe("documentation files", () => {
  it("only cleans interrupted staging files which still match their recorded identity", async () => {
    const entries = new Map<string, string>()
    for (const id of ["unchanged", "replaced"]) {
      const path = join(folder, ".tv-doc-" + id + ".tmp")
      await writeFile(path, "temporary")
      const stat = await lstat(path, { bigint: true })
      const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(":")
      entries.set("documentation.staging." + id, JSON.stringify({ path, identity }))
      if (id === "replaced") {
        await rename(path, join(folder, "moved"))
        await writeFile(path, "unrelated")
      }
    }
    await recoverStaging({
      keys: () => [...entries.keys()], get: key => entries.get(key) ?? null,
      delete: key => { entries.delete(key) }, set: vi.fn(),
    })
    expect(entries.size).toBe(0)
    expect((await readdir(folder)).sort()).toEqual([".tv-doc-replaced.tmp", "moved"])
    expect(await readFile(join(folder, ".tv-doc-replaced.tmp"), "utf8")).toBe("unrelated")
  })

  it("excludes the backup directory and its descendants from scheduled destinations", async () => {
    await expect(outsideBackups(folder, root)).rejects.toThrow(/outside backup storage/)
    await expect(outsideBackups(folder, folder)).rejects.toThrow(/outside backup storage/)
    await expect(outsideBackups(root, folder)).resolves.toBeUndefined()
  })

  it("preserves an existing export and cleans up staging when validation cancels publication", async () => {
    const path = join(folder, "report.pdf")
    await writeFile(path, "original")
    await expect(publishDocument(path, "pdf", pdf, async () => {
      expect(await readdir(folder)).toHaveLength(2)
      throw new Error("Cancelled")
    })).rejects.toThrow("Cancelled")
    expect(await readdir(folder)).toEqual(["report.pdf"])
    expect(await readFile(path, "utf8")).toBe("original")
  })

  it("never overwrites unattended exports or leaves temporary files on collision", async () => {
    const path = join(folder, "report.pdf")
    await writeFile(path, "original")
    await expect(publishDocument(path, "pdf", pdf, async () => {}, await inspectFolder(folder))).rejects.toMatchObject({ code: "EEXIST" })
    expect(await readdir(folder)).toEqual(["report.pdf"])
    expect(await readFile(path, "utf8")).toBe("original")
  })

  it("refuses invalid content and mismatched extensions before staging", async () => {
    const validate = vi.fn(async () => {})
    await expect(publishDocument(join(folder, "report.pdf"), "pdf", Buffer.from("invalid"), validate)).rejects.toThrow()
    await expect(publishDocument(join(folder, "report.docx"), "pdf", pdf, validate)).rejects.toThrow()
    expect(validate).not.toHaveBeenCalled()
    expect(await readdir(folder)).toEqual([])
  })

  it("retains multiply linked reports and unrelated names even with matching digests", async () => {
    const name = "TenuVault-" + tenant + "-20260101T120000Z-0123456789abcdef0123.pdf"
    const destination = await inspectFolder(folder)
    await writeFile(join(folder, name), pdf)
    await link(join(folder, name), join(folder, "copy.pdf"))
    await writeFile(join(folder, "personal.pdf"), pdf)
    await removeGenerated(destination, name, digestOf(pdf))
    await removeGenerated(destination, "personal.pdf", digestOf(pdf))
    expect(await readdir(folder)).toEqual([name, "copy.pdf", "personal.pdf"].sort())
  })
})
