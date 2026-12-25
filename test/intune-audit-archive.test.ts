import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { warmPowerShell } from "./helpers/warm-powershell"
import { archiveIntuneAudit } from "../src/main/backup/audit-archive"
import { GraphSession } from "../src/main/backup/graph-session"
import { RequestTimeoutError } from "../src/main/backup/request"
import { NetworkCircuit } from "../src/main/backup/engine"
import { AUDIT_ARCHIVE_FILE } from "../src/shared/intune/audit-archive"

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", `${process.env.HOME}/.local/bin/pwsh`].find(existsSync)
const powershell = warmPowerShell(pwsh!, 15_000)
afterAll(() => powershell.close())
// Starting PowerShell and compiling the runbook can take longer than 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 })
const started = "2026-11-23T12:00:00.000Z"
const tenant = "11111111-2222-3333-4444-555555555555"
const current = "backup-2026-11-23-120000"
const previous = "backup-2026-11-23-115900"
const earlier = "backup-2026-11-23-115800"
const other = "backup-2026-11-23-115930"
const from = "2026-11-23T11:29:00.000Z"
const next = "https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=page2"
const event = (id: string, activityDateTime: string) => ({ id, activityDateTime, actor: { applicationDisplayName: "Contoso IT" }, resources: [{ modifiedProperties: [{ oldValue: null, newValue: "updated" }] }] })
const alreadySaved = event("saved", "2026-11-23T11:57:00Z")
const late = event("late", "2026-11-23T11:53:00Z")
const fresh = event("fresh", "2026-11-23T11:59:30Z")
const pages = [{ value: [alreadySaved, late], "@odata.nextLink": next }, { value: [late, fresh] }]
const olderWindow = { from: "2025-11-23T11:58:00.000Z", to: "2026-11-23T11:58:00.000Z", count: 1 }
const files: Record<string, Record<string, unknown>> = {
  [`${other}/metadata.json`]: { TenantId: "other", AuditArchive: { ...olderWindow, to: started } },
  [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: { from: "2026-11-23T11:48:00.000Z", to: "2026-11-23T11:59:00.000Z", count: 0 } },
  [`${earlier}/metadata.json`]: { TenantId: tenant, AuditArchive: olderWindow },
  [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window: { from: "2026-11-23T11:48:00.000Z", to: "2026-11-23T11:59:00.000Z", count: 0 }, value: [] },
  [`${earlier}/${AUDIT_ARCHIVE_FILE}`]: { window: olderWindow, value: [alreadySaved] },
}
const folders = [earlier, current, previous, other]
type Page = { value: ReturnType<typeof event>[]; "@odata.nextLink"?: string }
type Fixture = {
  started: string
  tenant: string
  current: string
  folders: string[]
  files: Record<string, Record<string, unknown> | "unreadable">
  /** "oversized" is a page above the size limit in Azure, which the desktop does not have. */
  pages: (Page | "timeout" | "503" | "429" | "oversized")[]
  maxBytes?: number
  searchSeconds?: number
  /** How long each manifest takes. */
  readMs?: number
  /** How long the list of backups takes. */
  listMs?: number
}
const query = (url: string) => new URL(url).searchParams.toString()
const fixture: Fixture = { started, tenant, current, folders, files, pages }

/** The answers for 365 days: ten growing slices, then up to 30 days each. Graph refuses more after some 20 to 30 requests. */
const wholeYear = (last: Page["value"] = []): Page[] => Array.from({ length: 22 }, (_, slice) => ({ value: slice === 21 ? last : [] }))
const none: Page = { value: [] }

const sha256Of = (text: string) => createHash("sha256").update(text).digest("hex")
/** Names each saved archive in its manifest with the hash of its bytes, as a backup does. */
function hashed(input: Fixture): Fixture {
  const files = Object.fromEntries(Object.entries(input.files).map(([name, data]) => {
    const archive = input.files[name.replace("metadata.json", AUDIT_ARCHIVE_FILE)]
    if (!name.endsWith("/metadata.json") || typeof data === "string" || !data.AuditArchive || !archive) return [name, data]
    return [name, { ...data, AuditArchive: { sha256: sha256Of(JSON.stringify(archive)), ...data.AuditArchive } }]
  }))
  return { ...input, files }
}

async function runCloud(fixture: Fixture) {
  const input = { ...hashed(fixture), raw: Object.fromEntries(Object.entries(fixture.files).map(([name, data]) => [name, JSON.stringify(data)])) }
  const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-archive.ps1", import.meta.url))
  const output = await powershell.run([script], JSON.stringify(input))
  const { window, ...rest } = JSON.parse(output)
  if (!window) return { window: null, searchIncomplete: false, ...rest }
  const { sha256, searchIncomplete = false, ...saved } = window
  expect(sha256).toBe(rest.archive.sha256)
  const { sha256: _hash, ...archive } = rest.archive
  return { ...rest, window: saved, searchIncomplete, archive }
}

async function runDesktop(retry: boolean, source = fixture) {
  const input = hashed(source)
  const reads: string[] = []
  const attempts: string[] = []
  const notes: string[] = []
  const deadline = new AbortController()
  const graph = new GraphSession((async (url: string) => {
    attempts.push(url)
    if (retry && attempts.length === 1) return new Response(null, { status: 429, headers: { "retry-after": "0" } })
    // Every retry gets the same refusal.
    if (input.pages[reads.length - 1] === "503") return new Response(null, { status: 503, headers: { "retry-after": "0" } })
    const page = input.pages[reads.push(url) - 1]
    if (page === "429") return new Response(null, { status: 429, headers: { "retry-after": "301" } })
    if (page === "503") return new Response(null, { status: 503, headers: { "retry-after": "0" } })
    if (page === "timeout") deadline.abort(new RequestTimeoutError("timed out"))
    deadline.signal.throwIfAborted()
    if (!page) throw new Error("Unexpected Graph request.")
    return Response.json(page)
  }) as typeof fetch, async () => "token", new NetworkCircuit(5, deadline.signal))
  const put = vi.fn()
  const window = await archiveIntuneAudit({
    list: async () => {
      if (input.listMs) await new Promise(resolve => setTimeout(resolve, input.listMs))
      return { blobs: [], prefixes: input.folders.map((folder) => `${folder}/`) }
    },
    readJson: async (name) => {
      if (input.readMs) await new Promise(resolve => setTimeout(resolve, input.readMs))
      const data = input.files[name]
      if (data === "unreadable") throw new Error("Unreadable")
      return data ?? null
    },
    readHashed: async (name) => {
      const data = input.files[name]
      if (!data || data === "unreadable") throw new Error("Unreadable")
      return { value: data, sha256: sha256Of(JSON.stringify(data)) }
    },
    put,
  }, graph, input.tenant, input.current, new Date(input.started), { signal: deadline.signal, maxBytes: input.maxBytes, ...(input.searchSeconds === undefined ? {} : { searchMs: input.searchSeconds * 1000 }), note: message => notes.push(message) })
  if (!window) return { result: { window: null!, searchIncomplete: false, reads, notes, archive: null! }, attempts }
  const [name, body] = put.mock.calls[0]!
  // Each runner writes its own JSON spacing, so the hash is checked here and left out of the comparison.
  const { sha256, searchIncomplete = false, ...saved } = window
  expect(sha256).toBe(createHash("sha256").update(body).digest("hex"))
  return { result: { window: saved, searchIncomplete, reads, notes, archive: { name, body: JSON.parse(body) } }, attempts }
}

describe("Intune audit backup archive", () => {
  it("follows continuations, retries throttling and deduplicates within and across overlapping backups", async () => {
    const { result, attempts } = await runDesktop(true)
    expect(attempts.map(query)).toEqual([result.reads[0]!, result.reads[0]!, `${next}&$filter=${encodeURIComponent(new URL(result.reads[0]!).searchParams.get("$filter")!)}`].map(query))
    expect(new URL(result.reads[0]!).searchParams.get("$filter")).toBe(`activityDateTime ge ${from} and activityDateTime le ${started}`)
    const window = { from, to: started, count: 2 }
    expect(result).toMatchObject({ window, archive: { name: `${current}/${AUDIT_ARCHIVE_FILE}`, body: { window, value: [late, fresh] } } })
  })

  it.runIf(Boolean(pwsh))("writes the same archive file, window and raw events in PowerShell", async () => {
    const cloud = await runCloud(fixture)
    const { result: desktop } = await runDesktop(false)
    expect(cloud.reads.map(query)).toEqual(desktop.reads.map(query))
    expect(cloud.window).toEqual(desktop.window)
    expect(cloud.archive).toEqual(desktop.archive)
  }, 30_000)
})

describe("Intune audit checkpoint recovery", () => {
  async function assertParity(desktop: Awaited<ReturnType<typeof runDesktop>>["result"], input: Fixture) {
    if (!pwsh) return
    const cloud = await runCloud(input)
    expect(cloud.archive).toEqual(desktop.archive)
    expect(cloud.window).toEqual(desktop.window)
    expect(cloud.searchIncomplete).toBe(desktop.searchIncomplete)
    expect(cloud.notes).toEqual(desktop.notes)
    expect(cloud.reads.map(query)).toEqual(desktop.reads.map(query))
  }

  it.each(["deleted", "missing archive", "invalid window", "unreadable metadata"])("uses the earlier checkpoint when the latest backup has %s", async problem => {
    const input = { ...fixture, files: { ...fixture.files } }
    if (problem === "invalid window") input.files[`${previous}/metadata.json`] = { TenantId: tenant, AuditArchive: { ...olderWindow, to: "invalid" } }
    if (problem === "unreadable metadata") input.files[`${previous}/metadata.json`] = "unreadable"
    if (problem === "deleted") input.folders = input.folders.filter(folder => folder !== previous)
    delete input.files[`${previous}/${AUDIT_ARCHIVE_FILE}`]
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-23T11:28:00.000Z", to: started, count: 2 })
    expect(result.archive.body.value).toEqual([late, fresh])
    if (problem !== "deleted") expect(result.notes).toEqual([expect.stringContaining(`Skipped ${previous}`)])
    await assertParity(result, input)
  }, 25_000)

  it("starts with the whole history when the search for an archive takes too long", async () => {
    const input = { ...fixture, searchSeconds: 0, pages: wholeYear([late, fresh]) }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2025-11-23T12:00:00.000Z", to: started, count: 2 })
    expect(result.notes).toEqual([expect.stringContaining("Stopped looking for an earlier Intune audit archive")])
    expect(result.reads).toHaveLength(22)
    await assertParity(result, input)
  }, 25_000)

  it("reads a long slice that does not fit again in shorter ones, so the archive still fills up", async () => {
    const window = { from: "2026-11-01T10:00:00.000Z", to: "2026-11-01T12:00:00.000Z", count: 0 }
    const dense = (id: string, at: string) => ({ ...event(id, at), activity: "x".repeat(450) })
    const one = dense("one", "2026-11-04T00:00:00.000Z")
    const two = dense("two", "2026-11-05T00:00:00.000Z")
    const quiet = Array.from({ length: 6 }, () => none)
    const input: Fixture = {
      ...fixture, maxBytes: 1000, folders: [previous, current], pages: [...quiet, { value: [one, two] }, { value: [one] }, { value: [two] }],
      files: { [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } },
    }
    const { result } = await runDesktop(false, input)
    // Two days hold too much, one day fits, and the next day no longer does.
    expect(result.window).toEqual({ from: "2026-11-01T11:30:00.000Z", to: "2026-11-04T10:45:00.000Z", count: 1 })
    expect(result.archive.body.value).toEqual([one])
    expect(result.reads).toHaveLength(9)
    await assertParity(result, input)
    // A page above the size limit in Azure shortens the slice as well.
    if (pwsh) expect((await runCloud({ ...input, pages: [...quiet, "oversized", { value: [one] }, { value: [two] }] })).window).toEqual(result.window)
  }, 40_000)

  it("shortens a crowded long slice before Graph refuses, so a quiet day in it is still saved", async () => {
    const window = { from: "2026-11-01T10:00:00.000Z", to: "2026-11-01T12:00:00.000Z", count: 0 }
    const early = { ...event("early", "2026-11-04T00:00:00.000Z"), displayName: "Gr\u00f6\u00dfe \"1\" <a & b>", resources: [{ id: "nested", modifiedProperties: [{ oldValue: null, newValue: "[1.5,true]" }] }] }
    const busy = (page: number): Page => ({ value: [event(`busy-${page}`, "2026-11-05T00:00:00.000Z")], "@odata.nextLink": `${next}${page}` })
    const input: Fixture = {
      ...fixture, folders: [previous, current],
      pages: [...Array.from({ length: 6 }, () => none), busy(1), busy(2), busy(3), busy(4), { value: [early] }, busy(5), "503"],
      files: { [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } },
    }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-01T11:30:00.000Z", to: "2026-11-04T10:45:00.000Z", count: 1 })
    expect(result.archive.body.value).toEqual([early])
    expect(result.notes).toEqual([expect.stringContaining("stopped with HTTP 503")])
    await assertParity(result, input)
    // The fourth page was already paid for, so an interval that ends with it is saved as it is.
    const last = { value: [event("busy-4", "2026-11-05T00:00:00.000Z")] }
    const complete: Fixture = { ...input, started: "2026-11-05T10:45:00.000Z", pages: [...Array.from({ length: 6 }, () => none), busy(1), busy(2), busy(3), last] }
    const { result: whole } = await runDesktop(false, complete)
    expect(whole).toMatchObject({ window: { to: complete.started, count: 4 }, notes: [] })
    await assertParity(whole, complete)
  }, 45_000)

  it("shortens to whole days, so a burst ends the archive no earlier than the day it is in", async () => {
    const window = { from: "2026-11-01T10:00:00.000Z", to: "2026-11-01T12:00:00.000Z", count: 0 }
    const dense = (id: string) => ({ ...event(id, "2026-11-11T15:30:00.000Z"), activity: "x".repeat(450) })
    const burst = { value: [dense("one"), dense("two")] }
    // Six days are left for the ninth slice. A quarter of them would be a day and a half.
    const input: Fixture = {
      ...fixture, started: "2026-11-15T10:45:00.000Z", maxBytes: 1000, folders: [previous, current], pages: [...Array.from({ length: 8 }, () => none), burst, none, none, burst],
      files: { [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } },
    }
    const { result } = await runDesktop(false, input)
    expect(result.window.to).toBe("2026-11-11T10:45:00.000Z")
    await assertParity(result, input)
  }, 30_000)

  it("goes on from an archive far behind although many backups after its end hold none", async () => {
    const window = { from: "2026-11-21T11:40:00.000Z", to: "2026-11-21T12:00:00.000Z", count: 0 }
    const bare = ["backup-2026-11-22-120000", "backup-2026-11-21-130000"]
    const input: Fixture = {
      ...fixture, searchSeconds: 4, readMs: 2500, folders: [previous, ...bare, current],
      files: {
        [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] },
        ...Object.fromEntries(bare.map(name => [`${name}/metadata.json`, { TenantId: tenant }])),
      },
      pages: [none, none, none, none, none, none, { value: [late, fresh] }],
    }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-21T11:30:00.000Z", to: started, count: 2 })
    expect(result.notes).toEqual([`Stopped looking for Intune audit events that are already saved at ${bare[0]}. Some may be saved again.`])
    await assertParity(result, input)
  }, 25_000)

  it("still finds the last archive when the list of backups takes longer than the search may", async () => {
    const input: Fixture = { ...fixture, searchSeconds: 2, listMs: 2500 }
    const { result } = await runDesktop(false, input)
    expect(result).toMatchObject({ window: { from, to: started, count: 2 }, searchIncomplete: false, notes: [] })
    await assertParity(result, input)
  }, 25_000)

  it("leaves a stalled read to the search, not to the events", async () => {
    const input: Fixture = { ...fixture, searchSeconds: 1, readMs: 60_000, folders: [previous, current], pages: wholeYear() }
    const { result } = await runDesktop(false, input)
    expect(result.window.from).toBe("2025-11-23T12:00:00.000Z")
    expect(result.notes).toEqual([expect.stringContaining(`Stopped looking for an earlier Intune audit archive at ${previous}`)])
    await assertParity(result, input)
  }, 25_000)

  it("says which events were gone before they could be archived", async () => {
    const window = { from: "2025-10-01T00:00:00.000Z", to: "2025-11-17T00:00:00.000Z", count: 0 }
    const input: Fixture = { ...fixture, folders: [previous, current], files: { [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } }, pages: wholeYear() }
    const { result } = await runDesktop(false, input)
    expect(result.notes).toEqual(["The last Intune audit archive ended 2025-11-17T00:00:00.000Z. Intune no longer has the events between then and 2025-11-23T12:00:00.000Z, so they are not archived."])
    await assertParity(result, input)
  }, 25_000)

  it("says so as well when the last backup itself is older than the history", async () => {
    const old = "backup-2025-11-01-120000"
    const window = { from: "2025-10-01T00:00:00.000Z", to: "2025-11-01T12:00:00.000Z", count: 0 }
    const input: Fixture = { ...fixture, folders: [old, current], files: { [`${old}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${old}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } }, pages: wholeYear([fresh]) }
    const { result } = await runDesktop(false, input)
    expect(result.window.from).toBe("2025-11-23T12:00:00.000Z")
    expect(result.notes).toEqual([expect.stringContaining("The last Intune audit archive ended 2025-11-01T12:00:00.000Z")])
    await assertParity(result, input)
  }, 25_000)

  it("skips an event of the very first moment of the overlap that only an older archive holds", async () => {
    // Backups every 30 minutes: the middle one starts where the first ended and leaves that event out.
    const edge = event("edge", "2026-11-23T11:00:00.000Z")
    const [first, middle] = ["backup-2026-11-23-110000", "backup-2026-11-23-113000"]
    const windows = [{ from: "2026-11-23T10:00:00.000Z", to: "2026-11-23T11:00:00.000Z", count: 1 }, { from: "2026-11-23T10:30:00.000Z", to: "2026-11-23T11:30:00.000Z", count: 0 }] as const
    const input: Fixture = {
      ...fixture, folders: [first, middle, current], pages: [{ value: [edge] }, { value: [fresh] }],
      files: {
        [`${first}/metadata.json`]: { TenantId: tenant, AuditArchive: windows[0] }, [`${first}/${AUDIT_ARCHIVE_FILE}`]: { window: windows[0], value: [edge] },
        [`${middle}/metadata.json`]: { TenantId: tenant, AuditArchive: windows[1] }, [`${middle}/${AUDIT_ARCHIVE_FILE}`]: { window: windows[1], value: [] },
      },
    }
    const { result } = await runDesktop(false, input)
    expect(result.archive.body.value).toEqual([fresh])
    await assertParity(result, input)
  }, 25_000)

  it("reads no older backup once the last archive covers the overlap on its own", async () => {
    const window = { from: "2026-11-23T10:50:00.000Z", to: "2026-11-23T11:59:00.000Z", count: 1 }
    const input: Fixture = { ...fixture, files: { ...fixture.files, [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [alreadySaved] }, [`${earlier}/metadata.json`]: "unreadable" } }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from, to: started, count: 2 })
    expect(result.notes).toEqual([])
    await assertParity(result, input)
  }, 25_000)

  it("looks past old item retries for the checkpoint", async () => {
    const input = { ...fixture, folders: [...folders, "backup-retry-2024-01-01-120000"] }
    const { result } = await runDesktop(false, input)
    expect(result.window.from).toBe(from)
    await assertParity(result, input)
  }, 25_000)

  it.each([
    ["an empty continuation link", { value: [late], "@odata.nextLink": "" }],
    ["a link to another collection", { value: [late], "@odata.nextLink": "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations?$skiptoken=2" }],
    ["a link to another period", { value: [late], "@odata.nextLink": `https://graph.microsoft.com/beta/deviceManagement/auditEvents?$filter=${encodeURIComponent("activityDateTime lt 2020-01-01T00:00:00Z")}&$skiptoken=2` }],
  ])("never takes %s for the end of the events", async (_name, page) => {
    const input = { ...fixture, pages: [page, { value: [] }] }
    await expect(runDesktop(false, input)).rejects.toThrow()
    if (pwsh) await expect(runCloud(input)).rejects.toThrow("invalid Intune audit collection")
  }, 25_000)

  it.each([
    ["an imported backup", { Import: { sha256: "zip" } }, null],
    ["a changed archive", { AuditArchive: { from: "2026-11-23T11:48:00.000Z", to: "2026-11-23T11:59:00.000Z", count: 0, sha256: "0".repeat(64) } }, "missing or unreadable"],
    ["a window that ends in the future", { AuditArchive: { from: "2026-11-23T11:48:00.000Z", to: "2027-01-01T00:00:00.000Z", count: 0 } }, "ends after this backup started"],
  ])("never lets %s decide which events are saved", async (_name, extra, note) => {
    const input = { ...fixture, files: { ...fixture.files, [`${previous}/metadata.json`]: { ...fixture.files[`${previous}/metadata.json`] as Record<string, unknown>, ...extra } } }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-23T11:28:00.000Z", to: started, count: 2 })
    expect(result.notes).toEqual(note ? [expect.stringContaining(note)] : [])
    await assertParity(result, input)
  }, 25_000)

  it("leaves the audit log to an unfinished backup that started earlier, and never waits for a later one", async () => {
    const claimed = (folder: string, claim: Record<string, unknown> = { ArchivesIntuneAudit: true }): Fixture => ({ ...fixture, folders: [...fixture.folders, folder], files: { ...fixture.files, [`${folder}/.tenuvault-owner.json`]: { TenantId: tenant, ...claim } } })
    const later = claimed("backup-2026-11-23-120005")
    const { result } = await runDesktop(false, later)
    expect(result.window).toEqual({ from, to: started, count: 2 })
    await assertParity(result, later)
    const before = claimed("backup-2026-11-23-115958")
    const { result: skipped } = await runDesktop(false, before)
    expect(skipped).toMatchObject({ window: null, reads: [], notes: [expect.stringContaining("Another backup is still running")] })
    await assertParity(skipped, before)
    // A run that archives nothing never holds the events back.
    const silent = claimed("backup-2026-11-23-115958", {})
    const { result: own } = await runDesktop(false, silent)
    expect(own.window).toEqual({ from, to: started, count: 2 })
    await assertParity(own, silent)
  }, 30_000)

  it("leaves the audit log to a faster backup that started later, but only with its intact archive", async () => {
    const faster = "backup-2026-11-23-120100"
    const window = { from: "2026-11-23T11:29:00.000Z", to: "2026-11-23T12:01:00.500Z", count: 1 }
    const input: Fixture = { ...fixture, folders: [...fixture.folders, faster], files: { ...fixture.files, [`${faster}/metadata.json`]: { TenantId: tenant, Status: "Success", AuditArchive: window }, [`${faster}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [late] } } }
    const { result } = await runDesktop(false, input)
    expect(result).toMatchObject({ window: null, reads: [], notes: [expect.stringContaining("started later and already saved")] })
    await assertParity(result, input)
    const broken: Fixture = { ...input, files: { ...input.files, [`${faster}/${AUDIT_ARCHIVE_FILE}`]: "unreadable" } }
    const { result: saved } = await runDesktop(false, broken)
    expect(saved.window).toEqual({ from, to: started, count: 2 })
    await assertParity(saved, broken)
    // An intact file of another period proves nothing about this one.
    const elsewhere: Fixture = { ...input, files: { ...input.files, [`${faster}/${AUDIT_ARCHIVE_FILE}`]: { window: { ...window, to: "2026-11-23T11:30:00.000Z" }, value: [late] } } }
    const { result: own } = await runDesktop(false, elsewhere)
    expect(own.window).toEqual({ from, to: started, count: 2 })
    await assertParity(own, elsewhere)
  }, 30_000)

  it("saves its events although another backup is dated in the future by a wrong clock", async () => {
    const ahead = "backup-2099-01-01-120000"
    const window = { from: "2026-11-23T11:29:00.000Z", to: "2099-01-01T12:00:00.000Z", count: 0 }
    const input: Fixture = { ...fixture, folders: [...fixture.folders, ahead], files: { ...fixture.files, [`${ahead}/metadata.json`]: { TenantId: tenant, Status: "Success", AuditArchive: window }, [`${ahead}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } } }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from, to: started, count: 2 })
    expect(result.notes).toEqual([expect.stringContaining("ends after this backup started")])
    await assertParity(result, input)
  }, 25_000)

  it.each(["2026-11-23T12:20:00.000Z", "2026-11-23T15:10:00.000Z"])("continues from the latest saved event after a clock was corrected (%s)", async (now) => {
    const at = Date.parse(now)
    const iso = (minutes: number) => new Date(at - minutes * 60_000).toISOString()
    const name = (minutes: number) => `backup-${iso(minutes).slice(0, 19).replace("T", "-").replaceAll(":", "")}`
    // Its clock was three hours ahead, so its name is later than what it saved.
    const ahead = "backup-2026-11-23-150000"
    const aheadWindow = { from: "2026-11-23T10:00:00.000Z", to: "2026-11-23T12:00:00.000Z", count: 0 }
    const known = event("known", iso(15))
    const added = event("added", iso(5))
    const lastWindow = { from: iso(120), to: iso(10), count: 1 }
    const input: Fixture = {
      ...fixture, started: now, current: name(0), folders: [ahead, name(10), name(0)], pages: [{ value: [known, added] }],
      files: {
        [`${ahead}/metadata.json`]: { TenantId: tenant, AuditArchive: aheadWindow, AuditArchiveClockAhead: true }, [`${ahead}/${AUDIT_ARCHIVE_FILE}`]: { window: aheadWindow, value: [] },
        [`${name(10)}/metadata.json`]: { TenantId: tenant, AuditArchive: lastWindow }, [`${name(10)}/${AUDIT_ARCHIVE_FILE}`]: { window: lastWindow, value: [known] },
      },
    }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: iso(40), to: now, count: 1 })
    expect(result.archive.body.value).toEqual([added])
    await assertParity(result, input)
  }, 25_000)

  it("finds the latest archive behind several backups whose clock was ahead, also when it stops at the size limit", async () => {
    const entry = (name: string, from: string, to: string, value: Page["value"], ahead = false): Fixture["files"] => {
      const window = { from: `2026-11-${from}:00.000Z`, to: `2026-11-${to}:00.000Z`, count: value.length }
      return { [`${name}/metadata.json`]: { TenantId: tenant, AuditArchive: window, ...(ahead ? { AuditArchiveClockAhead: true } : {}) }, [`${name}/${AUDIT_ARCHIVE_FILE}`]: { window, value } }
    }
    const known = event("known", "2026-11-23T12:35:00.000Z")
    const added = event("added", "2026-11-23T12:45:00.000Z")
    const [first, second, good, now] = ["backup-2026-12-23-150000", "backup-2026-12-23-140000", "backup-2026-11-23-124000", "backup-2026-11-23-125000"]
    const files = { ...entry(first, "23T10:30", "23T12:00", [], true), ...entry(second, "23T09:00", "23T11:00", [], true), ...entry(good, "23T11:30", "23T12:40", [known]) }
    const input: Fixture = { ...fixture, started: "2026-11-23T12:50:00.000Z", current: now, folders: [first, second, good, now], pages: [{ value: [known, added] }], files }
    const { result } = await runDesktop(false, input)
    expect(result).toMatchObject({ window: { from: "2026-11-23T12:10:00.000Z", to: input.started, count: 1 }, notes: [] })
    await assertParity(result, input)
    // Every run gets further, although the wrong dates are still ahead.
    const dense = (id: string, at: string) => ({ ...event(id, at), activity: "x".repeat(450) })
    const days: Fixture = { ...input, started: "2026-11-25T12:50:00.000Z", current: "backup-2026-11-25-125000", folders: [first, second, good, "backup-2026-11-25-125000"], maxBytes: 1000, pages: [{ value: [dense("one", "2026-11-23T12:45:00.000Z")] }, { value: [dense("two", "2026-11-23T13:10:00.000Z")] }] }
    const { result: stopped } = await runDesktop(false, days)
    await assertParity(stopped, days)
    const next: Fixture = { ...days, started: "2026-11-25T13:50:00.000Z", current: "backup-2026-11-25-135000", folders: [...days.folders, "backup-2026-11-25-135000"], files: { ...files, [`${days.current}/metadata.json`]: { TenantId: tenant, AuditArchive: stopped.window, AuditArchivePartial: true }, [`${days.current}/${AUDIT_ARCHIVE_FILE}`]: stopped.archive.body }, pages: [none, { value: [dense("two", "2026-11-23T13:10:00.000Z")] }, "timeout"] }
    const { result: further } = await runDesktop(false, next)
    expect(Date.parse(further.window.to)).toBeGreaterThan(Date.parse(stopped.window.to))
    await assertParity(further, next)
  }, 45_000)

  it("goes back to the archive that reaches furthest once a failed read is over", async () => {
    const [good, partial, now] = ["backup-2026-11-23-110000", "backup-2026-11-23-113000", current]
    const goodWindow = { from: "2026-11-23T09:30:00.000Z", to: "2026-11-23T11:00:00.000Z", count: 0 }
    const goodFiles: Fixture["files"] = { [`${good}/metadata.json`]: { TenantId: tenant, AuditArchive: goodWindow }, [`${good}/${AUDIT_ARCHIVE_FILE}`]: { window: goodWindow, value: [] } }
    // Storage does not answer for the last archive, so this one starts over and stops early.
    const during: Fixture = { ...fixture, started: "2026-11-23T11:30:00.000Z", current: partial, folders: [good, partial], files: { ...goodFiles, [`${good}/metadata.json`]: "unreadable" }, pages: [none, none, "timeout"] }
    const { result: first } = await runDesktop(false, during)
    expect(first).toMatchObject({ window: { from: "2025-11-23T11:30:00.000Z", to: "2025-11-23T13:45:00.000Z" }, searchIncomplete: true })
    await assertParity(first, during)
    const after: Fixture = {
      ...fixture, current: now, folders: [good, partial, now], pages: [none, { value: [late] }],
      files: { ...goodFiles, [`${partial}/metadata.json`]: { TenantId: tenant, AuditArchive: { ...first.window, searchIncomplete: true }, AuditArchivePartial: true }, [`${partial}/${AUDIT_ARCHIVE_FILE}`]: first.archive.body },
    }
    const { result: second } = await runDesktop(false, after)
    expect(second).toMatchObject({ window: { from: "2026-11-23T10:30:00.000Z", to: started, count: 1 }, searchIncomplete: false, notes: [] })
    await assertParity(second, after)
  }, 30_000)

  it.each(["missing", "changed"])("reports the whole gap when the last expired archive is %s", async (problem) => {
    const [intact, broken] = ["backup-2025-11-01-000000", "backup-2025-11-17-000000"]
    const window = (from: string, to: string) => ({ from: `2025-${from}T00:00:00.000Z`, to: `2025-${to}T00:00:00.000Z`, count: 0 })
    const input: Fixture = {
      ...fixture, folders: [intact, broken, current], pages: wholeYear(),
      files: {
        [`${intact}/metadata.json`]: { TenantId: tenant, AuditArchive: window("10-01", "11-01") }, [`${intact}/${AUDIT_ARCHIVE_FILE}`]: { window: window("10-01", "11-01"), value: [] },
        [`${broken}/metadata.json`]: { TenantId: tenant, AuditArchive: { ...window("11-01", "11-17"), ...(problem === "changed" ? { sha256: "0".repeat(64) } : {}) } },
        ...(problem === "changed" ? { [`${broken}/${AUDIT_ARCHIVE_FILE}`]: { window: window("11-01", "11-17"), value: [] } } : {}),
      },
    }
    const { result } = await runDesktop(false, input)
    expect(result.notes).toEqual([expect.stringContaining(`Skipped ${broken}`), expect.stringContaining("The last Intune audit archive ended 2025-11-01T00:00:00.000Z")])
    await assertParity(result, input)
  }, 40_000)

  it("looks behind an archive that started over and is already too old", async () => {
    const [good, restarted] = ["backup-2026-11-21-120000", "backup-2026-11-22-120000"]
    const goodWindow = { from: "2026-11-20T11:30:00.000Z", to: "2026-11-21T12:00:00.000Z", count: 0 }
    const oldWindow = { from: "2025-11-22T12:00:00.000Z", to: "2025-11-22T14:15:00.000Z", count: 0 }
    const saved = (name: string, window: typeof goodWindow, extra = {}): Fixture["files"] => ({ [`${name}/metadata.json`]: { TenantId: tenant, AuditArchive: { ...window, ...extra } }, [`${name}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } })
    const input: Fixture = { ...fixture, folders: [good, restarted, current], files: { ...saved(good, goodWindow), ...saved(restarted, oldWindow, { searchIncomplete: true }) }, pages: [none, none, none, none, none, none, { value: [late] }] }
    const { result } = await runDesktop(false, input)
    expect(result).toMatchObject({ window: { from: "2026-11-21T11:30:00.000Z", to: started, count: 1 }, notes: [] })
    await assertParity(result, input)
    // Without a better one the gap is still named.
    const alone: Fixture = { ...input, folders: [restarted, current], files: saved(restarted, oldWindow, { searchIncomplete: true }), pages: wholeYear() }
    const { result: gap } = await runDesktop(false, alone)
    expect(gap.notes).toEqual([expect.stringContaining("The last Intune audit archive ended 2025-11-22T14:15:00.000Z")])
    await assertParity(gap, alone)
    // But not when the time ended before the better one was read.
    const slow: Fixture = { ...input, searchSeconds: 4, readMs: 2500, pages: wholeYear() }
    const { result: early } = await runDesktop(false, slow)
    expect(early.notes).toEqual([expect.stringContaining("Stopped looking for an earlier Intune audit archive")])
    expect(early.searchIncomplete).toBe(true)
    await assertParity(early, slow)
  }, 40_000)

  it.each(["Failed", "Cancelled"])("never continues from a backup that ended as %s", async (Status) => {
    const input: Fixture = { ...fixture, files: { ...fixture.files, [`${previous}/metadata.json`]: { ...fixture.files[`${previous}/metadata.json`] as Record<string, unknown>, Status } } }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-23T11:28:00.000Z", to: started, count: 2 })
    await assertParity(result, input)
  }, 25_000)

  it("moves past a busy start on every run, even when time runs out", async () => {
    const window = { from: "2026-11-21T10:00:00.000Z", to: "2026-11-21T12:00:00.000Z", count: 0 }
    const early = event("early", "2026-11-21T12:10:00.000Z")
    const dense = { ...event("dense", "2026-11-21T13:00:00.000Z"), activity: "x".repeat(450) }
    const input: Fixture = {
      ...fixture, maxBytes: 1000, folders: [previous, current], pages: [{ value: [early] }, { value: [dense] }],
      files: { [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } },
    }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-21T11:30:00.000Z", to: "2026-11-21T12:15:00.000Z", count: 1 })
    await assertParity(result, input)
    const again: Fixture = {
      ...input, current: "backup-2026-11-23-120100", started: "2026-11-23T12:01:00.000Z", folders: [previous, current, "backup-2026-11-23-120100"], pages: [{ value: [early] }, { value: [dense] }, "timeout"],
      files: { ...input.files, [`${current}/metadata.json`]: { TenantId: tenant, AuditArchive: result.window }, [`${current}/${AUDIT_ARCHIVE_FILE}`]: result.archive.body },
    }
    const { result: next } = await runDesktop(false, again)
    expect(next.window.to).toBe("2026-11-21T14:00:00.000Z")
    expect(next.archive.body.value).toEqual([dense])
    await assertParity(next, again)
  }, 30_000)

  it("keeps the events read before Graph starts to refuse, and fails when it refuses at once", async () => {
    const window = { from: "2026-11-21T10:00:00.000Z", to: "2026-11-21T12:00:00.000Z", count: 0 }
    const early = event("early", "2026-11-21T12:10:00.000Z")
    const input: Fixture = {
      ...fixture, folders: [previous, current], pages: [{ value: [early] }, "503"],
      files: { [`${previous}/metadata.json`]: { TenantId: tenant, AuditArchive: window }, [`${previous}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] } },
    }
    const { result } = await runDesktop(false, input)
    expect(result.window).toEqual({ from: "2026-11-21T11:30:00.000Z", to: "2026-11-21T12:15:00.000Z", count: 1 })
    expect(result.notes).toEqual([expect.stringContaining("stopped with HTTP 503")])
    await assertParity(result, input)
    // Graph can ask for a pause that no backup waits for.
    const { result: paused } = await runDesktop(false, { ...input, pages: [{ value: [early] }, "429"] })
    expect(paused.window).toEqual(result.window)
    expect(paused.notes).toEqual([expect.stringContaining("asked for a longer pause")])
    if (pwsh) expect((await runCloud({ ...input, pages: [{ value: [early] }, "429"] })).window).toEqual(result.window)
    const refused: Fixture = { ...input, pages: ["503"] }
    await expect(runDesktop(false, refused)).rejects.toMatchObject({ status: 503 })
    if (pwsh) await expect(runCloud(refused)).rejects.toThrow("Busy")
  }, 60_000)

  it("commits completed slices across size and time limits and finishes on the third backup", async () => {
    const date = (day: number, time: string) => `2026-11-${day}T${time}:00.000Z`
    const folder = (day: number, clock = "120000") => `backup-2026-11-${day}-${clock}`
    const seed = folder(20)
    const window = { from: date(20, "11:00"), to: date(20, "12:00"), count: 0 }
    const history: Fixture["files"] = {
      [`${seed}/metadata.json`]: { TenantId: tenant, AuditArchive: window },
      [`${seed}/${AUDIT_ARCHIVE_FILE}`]: { window, value: [] },
    }
    const first = event("first", date(20, "14:00"))
    const second = { ...event("second", date(21, "14:00")), activity: "x".repeat(500) }
    const third = event("third", date(22, "14:00"))

    async function backup(current: string, started: string, pages: Fixture["pages"], to: string, events: Page["value"]) {
      const input = { ...fixture, files: { ...history }, folders: [...Object.keys(history).filter(key => key.endsWith("/metadata.json")).map(key => key.split("/")[0]!), current], current, started, pages, maxBytes: 1000 }
      const { result } = await runDesktop(false, input)
      expect(result.window.to).toBe(to)
      expect(result.archive.body.value).toEqual(events)
      await assertParity(result, input)
      history[`${current}/metadata.json`] = { TenantId: tenant, AuditArchive: result.window }
      history[result.archive.name] = result.archive.body
      return result.window
    }

    await backup(folder(23), date(23, "12:00"), [none, none, { value: [first] }, none, none, { value: [second] }], date(21, "10:45"), [first])
    await backup(folder(23, "120100"), date(23, "12:01"), [none, none, { value: [second] }, "timeout"], date(21, "15:30"), [second])
    const finalEnd = date(23, "12:02")
    const final = await backup(folder(23, "120200"), finalEnd, [none, none, none, none, { value: [third] }, none], finalEnd, [third])
    expect(final.from).toBe(date(21, "15:00"))
  }, 30_000)
})

it.runIf(Boolean(pwsh))("reads a page again in Azure when its connection ends in the middle", () => {
  const script = fileURLToPath(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url))
  const read = (failures: number) => JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-Command", `
    . '${script.replace(/'/g, "''")}' -LibraryOnly
    function Start-TvRetryDelay { }
    Add-Type -TypeDefinition 'public class CutStream : System.IO.MemoryStream { public override System.Threading.Tasks.Task<int> ReadAsync(byte[] b, int o, int c, System.Threading.CancellationToken t) { return System.Threading.Tasks.Task.FromException<int>(new System.IO.IOException("reset")); } public override System.Threading.Tasks.ValueTask<int> ReadAsync(System.Memory<byte> b, System.Threading.CancellationToken t) { return System.Threading.Tasks.ValueTask.FromException<int>(new System.IO.IOException("reset")); } }'
    $script:sent = 0
    $script:HttpClient = [pscustomobject]@{} | Add-Member -PassThru -MemberType ScriptMethod -Name SendAsync -Value {
      $script:sent++
      $response = [System.Net.Http.HttpResponseMessage]::new(200)
      $response.Headers.Date = [DateTimeOffset]::UtcNow.AddHours(-3)
      $response.Content = if ($script:sent -le ${failures}) { [System.Net.Http.StreamContent]::new([CutStream]::new()) } else { [System.Net.Http.StringContent]::new('{"value":[]}') }
      return [System.Threading.Tasks.Task[System.Net.Http.HttpResponseMessage]]::FromResult($response)
    }
    $text = $null; $status = $null
    try { $text = (Invoke-TvHttp -Uri 'https://graph.microsoft.com/beta/x' -Token 't' -MaxBytes 1000 -BudgetMs 30000 -RetryWithinBudget).Text }
    catch { $status = $_.Exception.Status }
    [Console]::Out.Write((ConvertTo-Json -Compress @{ sent = $script:sent; text = $text; status = $status; ahead = [Math]::Round(([DateTime]::UtcNow - $script:MicrosoftZero.AddMilliseconds($script:RunClock.ElapsedMilliseconds)).TotalMinutes) }))`], { encoding: "utf8", timeout: 60_000 }))
  expect(read(1)).toEqual({ sent: 2, text: '{"value":[]}', status: null, ahead: 180 })
  // Without an answer the archive keeps what it has, like the desktop.
  expect(read(3)).toEqual({ sent: 3, text: null, status: 0, ahead: 180 })
})

it.runIf(Boolean(pwsh))("renews an expired token in Azure within the time the archive has left", () => {
  const script = fileURLToPath(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url))
  const run = (budgetMs: number, renewal: string) => JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-Command", `
    . '${script.replace(/'/g, "''")}' -LibraryOnly
    $script:timeouts = @(); $script:sent = 0
    function Invoke-RestMethod { param($Uri, $Headers, $Method, $TimeoutSec) $script:timeouts += $TimeoutSec; ${renewal} }
    $script:TvMintedTokens['old'] = @{ Resource = 'https://graph.microsoft.com/'; At = [DateTime]::UtcNow.AddHours(-2) }
    $script:HttpClient = [pscustomobject]@{} | Add-Member -PassThru -MemberType ScriptMethod -Name SendAsync -Value {
      $script:sent++
      $expired = $args[0].Headers.Authorization.Parameter -eq 'old'
      $response = [System.Net.Http.HttpResponseMessage]::new($(if ($expired) { 401 } else { 200 }))
      $response.Content = [System.Net.Http.StringContent]::new('{"value":[]}')
      return [System.Threading.Tasks.Task[System.Net.Http.HttpResponseMessage]]::FromResult($response)
    }
    $text = $null; $failure = $null; $status = $null
    try { $text = (Invoke-TvHttp -Uri 'https://graph.microsoft.com/beta/x' -Token 'old' -MaxBytes 1000 -BudgetMs ${budgetMs} -RetryWithinBudget).Text }
    catch { $failure = $_.Exception.GetType().Name; $status = $_.Exception.Status }
    [Console]::Out.Write((ConvertTo-Json -Compress @{ sent = $script:sent; text = $text; failure = $failure; status = $status; timeouts = @($script:timeouts) }))`], { encoding: "utf8", timeout: 60_000 }))
  expect(run(10_000, "@{ access_token = 'new' }")).toEqual({ sent: 2, text: '{"value":[]}', failure: null, status: null, timeouts: [9] })
  // The renewal took what was left, so no second request starts.
  expect(run(2000, "Start-Sleep -Milliseconds 2100; @{ access_token = 'new' }")).toMatchObject({ sent: 1, text: null, failure: "TvAuditBudgetError" })
  // A refused renewal is an answer of Graph to the archive, which keeps the slices read before.
  expect(run(1900, "throw 'refused'")).toEqual({ sent: 1, text: null, failure: "TvHttpError", status: 401, timeouts: [1] })
}, 60_000)
