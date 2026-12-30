import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { createHash } from "node:crypto"
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { desktopRetention } from "./helpers/azure-retention"
import { AzureSettings } from "../src/main/settings-transfer/azure"
import { BackupScopes } from "../src/main/backup/scopes"
import { ModuleSettings } from "../src/main/services/settings"
import { BackupEngine, type BackupEngineDeps } from "../src/main/backup/engine"
import { POST as listBackups } from "../src/portal/app/api/list-backups/route"
import { retentionBackupTime, savedRetentionPolicy, selectRetentionTiers } from "../src/shared/backup-retention"
import type { RetentionLimits } from "../src/main/backup/retention-budget"
import { registerStorageToken } from "../src/main/storage/azure-seal"
import { backupBlobName, backupContainer, isLargeBackup, LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"
import { BACKUP_CONTAINER, BACKUP_OWNER_FILE } from "../src/shared/constants"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import type { RetentionPolicy } from "../src/shared/backup-retention"
import { containerProperties } from "./fixtures/container-properties"
import { memoryStore, withServerDate } from "./helpers"
import { CLIENT, jwt, registerTestTypes, TENANT, testType } from "./helpers/backup-fixture"

const OTHER = "99999999-9999-9999-9999-999999999999"
const FOLDERS = ["DeviceCategories", "AuthorizationPolicy"]
const policy = { id: "one", displayName: "One" }
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const stamp = (time: string | Date) => new Date(time).toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "")
const day = 86_400_000

const largeType = testType("AuthorizationPolicy", "synthetic", { volume: "large", listOnly: true, apiVersion: "v1.0", inventory: true })
let undo: () => void

/** Both backup containers of an Azure account in memory, and engines that back up two small types to it. */
function azure(options: {
  days?: number
  retentionDays?: BackupEngineDeps["retentionDays"]
  tiers?: RetentionPolicy
  limits?: RetentionLimits
  prepareCopy?: (intent: { jobId: string }) => void
  onQueued?: (job: { id: string; tenantId: string; storageAccountName: string }) => void
  retentionRevoked?: (jobId: string) => boolean
  holdRetention?: BackupEngineDeps["holdRetention"]
  reader?: boolean
  governedRetention?: (id: string, account: string) => Promise<number | undefined>
  sharedRetention?: (days: number) => Promise<number>
  override?: (method: string, name: string, url: URL) => Response | undefined
} = {}) {
  vi.useFakeTimers()
  const settings = { days: 30, ...options }
  const saved = new Map<string, Buffer>()
  const etag = (key: string) => `"${createHash("sha256").update(key).update(saved.get(key) ?? "").digest("hex").slice(0, 20)}"`
  const calls: string[] = []
  const progress = memoryStore()
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const answer = (response: Response) => withServerDate(response, new Date())
    if (url.hostname === "graph.microsoft.com") {
      if (url.pathname === "/v1.0/synthetic" || url.pathname.endsWith("/deviceCategories")) return answer(Response.json({ value: [policy] }))
      return answer(Response.json(policy))
    }
    const container = url.pathname.split("/")[1]!
    const key = decodeURIComponent(url.pathname.slice(1))
    const listing = url.searchParams.get("comp") === "list"
    calls.push(`${request.method} ${listing ? `list ${container}/${url.searchParams.get("prefix")}` : key}`)
    const overridden = settings.override?.(request.method, listing ? `list ${url.searchParams.get("prefix")}` : key, url)
    if (overridden) return answer(overridden)
    const properties = containerProperties(url, request.method)
    if (properties) return answer(properties)
    if (listing) {
      const prefix = `${container}/${url.searchParams.get("prefix") ?? ""}`
      const names = [...saved.keys()].filter(name => name.startsWith(prefix))
      const delimited = url.searchParams.has("delimiter")
      const folders = delimited ? [...new Set(names.filter(name => name.slice(prefix.length).includes("/")).map(name => prefix + name.slice(prefix.length).split("/")[0] + "/"))] : []
      const files = delimited ? names.filter(name => !name.slice(prefix.length).includes("/")) : names
      const short = (name: string) => name.slice(container.length + 1)
      return answer(new Response(`<EnumerationResults><Blobs>${folders.map(name => `<BlobPrefix><Name>${short(name)}</Name></BlobPrefix>`).join("")}${files.map(name => `<Blob><Name>${short(name)}</Name><Properties><Content-Length>${saved.get(name)!.length}</Content-Length><Etag>${etag(name)}</Etag></Properties></Blob>`).join("")}</Blobs><NextMarker /></EnumerationResults>`))
    }
    if (request.method === "PUT") {
      if (!url.search) saved.set(key, Buffer.from(await request.arrayBuffer()))
      return answer(new Response(null, { status: 201, headers: { etag: etag(key), "x-ms-lease-id": "lease" } }))
    }
    if (request.method === "DELETE") {
      saved.delete(key)
      return answer(new Response(null, { status: 202 }))
    }
    return answer(new Response(request.method === "HEAD" || !saved.has(key) ? null : new Uint8Array(saved.get(key)!), { status: saved.has(key) ? 200 : 404, headers: { etag: etag(key) } }))
  }) as typeof globalThis.fetch
  const key = (name: string) => `${backupContainer(name)}/${backupBlobName(name)}`
  const write = (name: string, value: unknown) => void saved.set(key(name), Buffer.from(typeof value === "string" ? value : JSON.stringify(value)))
  const engine = new BackupEngine({
    fetch,
    getToken: async () => { registerStorageToken("token", TENANT); return jwt({ scp: "Policy.Read.All" }) },
    services: () => ({ services: ["intune", "entra"] }),
    retentionDays: options.retentionDays ?? (() => settings.days),
    unattendedTokens: () => options.reader ? { mode: "app-only", graph: async () => jwt({ roles: ["Policy.Read.All"] }), storage: async () => "token" } : null,
    governedRetention: options.governedRetention,
    retentionRevoked: options.retentionRevoked,
    prepareCopy: options.prepareCopy, onQueued: options.onQueued, holdRetention: options.holdRetention,
    retentionTiers: () => settings.tiers ?? {},
    ...(options.sharedRetention && { sharedRetention: async (_tenant, _account, days) => options.sharedRetention!(days) }),
    retentionLimits: options.limits,
    retentionProgress: progress,
  })
  /** An ordinary, large or mixed backup made at `time`, complete unless `manifest` says otherwise. */
  const seed = (time: string, kind: "ordinary" | "large" | "mixed" = "ordinary", manifest: Record<string, unknown> = {}, tenant: string | null = TENANT) => {
    const ordinary = `backup-${stamp(time)}`, large = `backup-large-${stamp(time)}`
    const common = { ...(tenant && { TenantId: tenant }), RunId: `run-${stamp(time)}`, Status: "Success", Failures: 0, Coverage: "Complete" }
    if (kind !== "large") {
      write(`${ordinary}/DeviceCategories/one.json`, policy)
      write(`${ordinary}/metadata.json`, { BackupFolder: ordinary, ...common, Scope: { Included: ["DeviceCategories"] }, Items: { "DeviceCategories/one": { file: "one.json", sha256: sha256(policy) } }, ItemCounts: { DeviceCategories: 1, TotalPolicies: 1 }, ...(kind === "mixed" && { CompanionBackup: large }), ...manifest })
    }
    if (kind !== "ordinary") {
      const index = [{ id: "one", file: "one.json", hash: snapshotHash(policy) }]
      write(`${large}/AuthorizationPolicy/one.json`, policy)
      write(`${large}/_index/AuthorizationPolicy/000000.json`, index)
      write(`${large}/metadata.json`, { BackupFolder: large, ...common, Scope: { Included: ["AuthorizationPolicy"] }, Items: {}, ItemCounts: { AuthorizationPolicy: 1, TotalPolicies: 0 }, LargeItems: { AuthorizationPolicy: { version: 1, count: 1, shards: 1, complete: true } }, LargeIndexHashes: { "_index/AuthorizationPolicy/000000.json": sha256(index) }, ...(kind === "mixed" && { CompanionBackup: ordinary }), ...(kind === "large" && manifest) })
    }
    return { ordinary, large }
  }
  const run = async (time: string | Date, types = FOLDERS) => {
    undo()
    // A backup scope only knows the app's own types, so an ordinary run leaves the large test type out of the registry.
    undo = registerTestTypes(types.includes(FOLDERS[1]!) ? [largeType] : [])
    vi.setSystemTime(new Date(time))
    registerStorageToken("token", TENANT)
    const job = engine.start({ trigger: options.reader ? "scheduled" : "manual", tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso", scope: { excluded: INTUNE_TYPES.filter(type => !types.includes(type.folder)).map(type => type.folder) } })
    await engine.waitForJob(job)
    expect(job.status, job.log.join("\n")).toBe("Completed")
    return job
  }
  const folders = (large = false) => [...new Set([...saved.keys()].map(name => name.split("/")).flatMap(([container, first, second]) =>
    container === (large ? LARGE_BACKUP_CONTAINER : BACKUP_CONTAINER) ? [first === "payload" ? second! : first!] : []))].filter(name => isLargeBackup(name) === large).sort()
  const files = (folder: string) => [...saved.keys()].filter(name => name.includes(`/${folder}/`)).length
  return { settings, saved, calls, fetch, progress, write, key, seed, run, folders, files }
}

const zone = process.env.TZ
beforeAll(() => { process.env.TZ = "UTC"; undo = registerTestTypes([]) })
afterAll(() => { undo(); if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const logOf = (job: { log: string[] }) => job.log.join("\n")

/** The copies Backup History labels, from its real list route. */
async function labelled(f: ReturnType<typeof azure>, now: Date, days: number, policy: RetentionPolicy) {
  registerStorageToken("token", TENANT)
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "login.microsoftonline.com") return Promise.resolve(Response.json({ access_token: "token" }))
    return f.fetch(input, init)
  })
  const response = await listBackups(new NextRequest("http://tenuvault.internal/api/list-backups", {
    method: "POST",
    body: JSON.stringify({ tenantId: TENANT, appId: "app", clientSecret: "placeholder", subscriptionId: "sub", resourceGroupName: "rg", storageAccountName: "contoso", summary: true }),
  }))
  expect(response.ok).toBe(true)
  const data = await response.json()
  const entries = [...data.backups, ...(data.unread ?? []).map((id: string) => ({ id, retentionQuality: "unknown" }))]
  return selectRetentionTiers(entries.flatMap((b) => b.retentionQuality && retentionBackupTime(b.id) !== null ? [{ id: b.id, time: retentionBackupTime(b.id)!, quality: b.retentionQuality }] : []), now, days, policy).tiers
}

describe("monthly and yearly copies", () => {
  it.each(["ordinary", "large", "mixed"] as const)("end up as exactly the daily window plus the copies after three years of %s backups", async kind => {
    const f = azure({ tiers: { retentionMonths: 6, retentionYears: 2 }, limits: { candidates: 4, requests: 5_000, bytes: 10_000_000 } })
    const types = kind === "ordinary" ? [FOLDERS[0]!] : kind === "large" ? [FOLDERS[1]!] : FOLDERS
    const last = Date.parse("2026-11-20T12:00:00Z")
    const times: number[] = []
    for (let time = last - 1095 * day; time <= last; time += 5 * day) times.push(time)
    for (const time of times) await f.run(new Date(time), types)
    // A few more runs let the reviews of four backups each catch up. They are part of the daily window.
    for (let extra = 1; extra <= 6; extra++) { times.push(last + extra * 60_000); await f.run(new Date(last + extra * 60_000), types) }
    const now = times.at(-1)!
    const newestOf = (match: (date: Date) => boolean) => times.filter(time => match(new Date(time))).at(-1)!
    const months = Array.from({ length: 6 }, (_, index) => new Date(Date.UTC(2026, 9 - index, 1))).map(month => newestOf(date => date.getUTCFullYear() === month.getUTCFullYear() && date.getUTCMonth() === month.getUTCMonth()))
    const years = [2025, 2024].map(year => newestOf(date => date.getUTCFullYear() === year))
    const expected = [...new Set([...times.filter(time => time >= now - 30 * day), ...months, ...years])]
    // The newest backup of October is still in the daily window, so the sixth monthly copy is April's.
    if (months[0]! >= now - 30 * day) expected.push(newestOf(date => date.getUTCFullYear() === 2026 && date.getUTCMonth() === 3))
    const names = (prefix: string) => [...new Set(expected)].map(time => `${prefix}${stamp(new Date(time))}`).sort()
    if (kind !== "large") expect(f.folders()).toEqual(names("backup-"))
    if (kind !== "ordinary") expect(f.folders(true)).toEqual(names("backup-large-"))
    for (const folder of [...f.folders(), ...f.folders(true)]) expect(f.files(folder), folder).toBeGreaterThanOrEqual(3)
  }, 60_000)

  it("sends the same requests as before when both tiers are off", async () => {
    const requests = async (tiers: RetentionPolicy) => {
      const f = azure({ tiers })
      f.seed("2026-06-10T02:00:00Z", "mixed"); f.seed("2026-06-20T02:00:00Z"); f.seed("2026-10-30T02:00:00Z", "mixed")
      await f.run("2026-11-20T12:00:00Z")
      return { calls: f.calls.sort(), saved: f.saved.size }
    }
    const off = await requests({ retentionMonths: 0, retentionYears: 0 })
    expect(off).toEqual(await requests({}))
    expect(off.calls.some(call => call.startsWith("DELETE"))).toBe(true)
  })

  it("never deletes a copy in favor of a better one that a later run would review", async () => {
    const f = azure({ tiers: { retentionMonths: 3 }, limits: { candidates: 2, requests: 5_000, bytes: 10_000_000 } })
    const masked = f.seed("2026-06-28T02:00:00Z", "ordinary", { MaskedSecretItems: [{ Folder: "DeviceCategories", Id: "one" }] })
    for (const date of ["20", "22", "24", "26"]) f.seed(`2026-08-${date}T02:00:00Z`)
    const full = f.seed("2026-06-02T02:00:00Z")
    for (let run = 0; run < 6; run++) {
      await f.run(new Date(Date.parse("2026-11-20T12:00:00Z") + run * 60_000), [FOLDERS[0]!])
      expect(f.files(full.ordinary)).toBe(2)
    }
    expect(f.files(masked.ordinary)).toBe(0)
    expect(f.folders().filter(name => name.startsWith("backup-2026-08"))).toEqual(["backup-2026-08-26-020000"])
  })

  it("keeps the whole month and year of a backup that cannot be read, and goes on with other months", async () => {
    let broken = true
    const unread = "backup-2026-07-25-020000"
    const f = azure({ tiers: { retentionMonths: 6 }, limits: { candidates: 32, requests: 5_000, bytes: 10_000_000 }, override: (method, name) => broken && method === "GET" && name === `${BACKUP_CONTAINER}/${unread}/metadata.json` ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    for (const time of ["2026-07-05", "2026-07-15", "2026-07-25", "2026-06-05", "2026-06-15"]) f.seed(`${time}T02:00:00Z`)
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.folders().slice(0, -1)).toEqual(["backup-2026-06-15-020000", "backup-2026-07-05-020000", "backup-2026-07-15-020000", unread])
    expect(logOf(job)).toContain("Could not read 1 backup. Every backup from the same month or year was kept.")
    broken = false
    await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    expect(f.folders().slice(0, -2)).toEqual(["backup-2026-06-15-020000", unread])
  })

  it("keeps the other backups of a month while its copy is damaged, and cleans up other months", async () => {
    const f = azure({ tiers: { retentionMonths: 2 }, limits: { candidates: 32, requests: 5_000, bytes: 10_000_000 } })
    const july = f.seed("2026-07-05T02:00:00Z"), june = f.seed("2026-06-05T02:00:00Z")
    const copy = f.seed("2026-07-25T02:00:00Z"), juneCopy = f.seed("2026-06-25T02:00:00Z")
    f.write(`${copy.ordinary}/DeviceCategories/one.json`, { id: "changed" })
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    for (const folder of [july, copy, juneCopy]) expect(f.files(folder.ordinary)).toBe(2)
    expect(f.files(june.ordinary)).toBe(0)
    expect(logOf(job)).toContain("Kept 1 older backup because the copy that stays for the same month or year could not be verified.")
  })

  it("keeps both halves of a mixed copy and counts a run without its large half as partial", async () => {
    const f = azure({ tiers: { retentionMonths: 2 } })
    const whole = f.seed("2026-07-05T02:00:00Z", "mixed"), half = f.seed("2026-07-25T02:00:00Z", "mixed")
    for (const name of [...f.saved.keys()].filter(name => name.includes(half.large))) f.saved.delete(name)
    const alone = f.seed("2026-06-25T02:00:00Z", "large"), older = f.seed("2026-06-05T02:00:00Z", "large")
    // An ordinary backup of the same month does not hold what the large one holds.
    const beside = f.seed("2026-06-28T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z")
    expect(f.files(whole.ordinary)).toBe(2)
    expect(f.files(whole.large)).toBe(3)
    expect(f.files(alone.large)).toBe(3)
    expect(f.files(beside.ordinary)).toBe(2)
    expect(f.files(older.large)).toBe(0)
  })

  it("keeps mixed backups of a month but cleans up others while large storage is unavailable", async () => {
    const f = azure({ tiers: { retentionMonths: 3 }, override: (_method, name, url) => (name + url.pathname).includes(LARGE_BACKUP_CONTAINER) ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    const mixed = f.seed("2026-07-20T02:00:00Z", "mixed"), beside = f.seed("2026-07-05T02:00:00Z")
    const june = f.seed("2026-06-25T02:00:00Z"), expired = f.seed("2026-06-05T02:00:00Z")
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    for (const folder of [mixed, beside, june]) expect(f.files(folder.ordinary)).toBe(2)
    expect(f.files(expired.ordinary)).toBe(0)
    expect(f.calls.filter(call => call.includes(`list ${LARGE_BACKUP_CONTAINER}`))).toEqual([])
    expect(logOf(job)).toContain("Could not read 1 backup.")
  })

  it("keeps the unfinished large half of a copy", async () => {
    const f = azure({ tiers: { retentionMonths: 1 } })
    const { ordinary, large } = f.seed("2026-07-05T02:00:00Z", "mixed")
    const manifest = JSON.parse(f.saved.get(f.key(`${large}/metadata.json`))!.toString())
    f.write(`${large}/metadata.json`, { ...manifest, Status: "CompletedWithWarnings", Failures: 1, Coverage: "Incomplete" })
    f.write(`${large}/${BACKUP_OWNER_FILE}`, { Source: "TenuVault Desktop", TenantId: TENANT, RunId: manifest.RunId, CompanionBackup: ordinary, LargeInventory: { version: 1 } })
    await f.run("2026-11-20T12:00:00Z")
    expect(f.files(ordinary)).toBe(2)
    expect(f.files(large)).toBe(4)
    f.settings.tiers = {}
    await f.run("2026-11-20T13:00:00Z")
    expect(f.files(large)).toBe(0)
  })

  it("keeps the fallback when the copy disappears between planning and the first delete", async () => {
    let onLookup: (() => void) | undefined
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, _name, url) => { if (url.searchParams.has("include")) { onLookup?.(); onLookup = undefined } return undefined } })
    const older = f.seed("2026-07-05T02:00:00Z"), copy = f.seed("2026-07-25T02:00:00Z")
    onLookup = () => { for (const name of [...f.saved.keys()].filter(name => name.includes(copy.ordinary))) f.saved.delete(name) }
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(copy.ordinary)).toBe(0)
    expect(f.files(older.ordinary)).toBe(2)
    expect(logOf(job)).toContain("changed before cleanup completed")
  })

  it.each([
    ["the plan", (url: URL) => url.searchParams.has("include")],
    ["the last check", (url: URL) => url.searchParams.get("comp") === "lease"],
  ])("deletes nothing when the settings change after %s", async (_when, matches) => {
    let change: (() => void) | undefined
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, _name, url) => { if (matches(url)) { change?.(); change = undefined } return undefined } })
    f.seed("2026-07-25T02:00:00Z")
    const june = f.seed("2026-06-25T02:00:00Z")
    change = () => { f.settings.tiers = { retentionMonths: 2 } }
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(2)
    expect(f.calls.some(call => call.startsWith("DELETE"))).toBe(false)
    expect(logOf(job)).toContain("The retention settings changed during cleanup")
    await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(2)
  })

  it("prefers a whole backup with a smaller scope over a run that lost its large half", async () => {
    const f = azure({ tiers: { retentionMonths: 1 } })
    const whole = f.seed("2026-07-05T02:00:00Z", "ordinary", { Scope: { Excluded: ["DeviceCompliancePolicies"], Included: ["DeviceCategories"] } })
    const half = f.seed("2026-07-25T02:00:00Z", "mixed")
    for (const name of [...f.saved.keys()].filter(name => name.includes(half.large))) f.saved.delete(name)
    await f.run("2026-11-20T12:00:00Z")
    expect(f.files(whole.ordinary)).toBe(2)
  })

  it("does not give up an older month while a newer copy is damaged", async () => {
    const f = azure({ tiers: { retentionMonths: 1 }, limits: { candidates: 32, requests: 5_000, bytes: 10_000_000 } })
    const june = f.seed("2026-06-25T02:00:00Z"), july = f.seed("2026-07-25T02:00:00Z")
    f.saved.delete(f.key(`${july.ordinary}/DeviceCategories/one.json`))
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(2)
    expect(logOf(job)).toContain("could not be verified")
    f.write(`${july.ordinary}/DeviceCategories/one.json`, policy)
    await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(0)
    expect(f.files(july.ordinary)).toBe(2)
  })

  it("cleans up ordinary backups while a planned deletion of a large one cannot be listed", async () => {
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, name, url) => (name + url.pathname).includes(LARGE_BACKUP_CONTAINER) ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    const july = f.seed("2026-07-25T02:00:00Z"), june = f.seed("2026-06-25T02:00:00Z"), { large } = f.seed("2026-05-25T02:00:00Z", "large")
    f.progress.set(`${TENANT}/contoso/true`, JSON.stringify({ reviews: {}, deletions: { [`${large}/`]: { prefixes: [`${large}/`], remnant: false, folders: [FOLDERS[1]], untagged: false, remaining: { [`${large}/metadata.json`]: '"planned"' }, deleted: [] } } }))
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(0)
    expect(f.files(july.ordinary)).toBe(2)
  })

  it("keeps the period of a planned mixed deletion whose large half cannot be listed", async () => {
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, name, url) => (name + url.pathname).includes(LARGE_BACKUP_CONTAINER) ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    const { ordinary, large } = f.seed("2026-07-25T02:00:00Z", "mixed"), older = f.seed("2026-07-05T02:00:00Z")
    f.progress.set(`${TENANT}/contoso/false`, JSON.stringify({ reviews: {}, deletions: { [`${ordinary}/`]: { prefixes: [`${ordinary}/`, `${large}/`], remnant: false, folders: FOLDERS, untagged: false, remaining: { [`${ordinary}/metadata.json`]: '"planned"' }, deleted: [] } } }))
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    for (const folder of [ordinary, older.ordinary]) expect(f.files(folder)).toBe(2)
    expect(logOf(job)).toContain("Could not read 1 backup.")
  })

  it.each([
    ["belongs to another tenant", {}, OTHER],
    ["cannot be read", { TenantId: "" }, TENANT],
  ])("keeps backups that name no tenant when a large backup %s", async (_what, manifest, tenant) => {
    const f = azure({ tiers: { retentionMonths: 6 } })
    const untagged = ["2026-06-05", "2026-06-25", "2026-07-05", "2026-07-25"].map(date => f.seed(`${date}T02:00:00Z`, "ordinary", {}, null))
    f.seed("2026-07-10T02:00:00Z", "large", manifest, tenant)
    await f.run("2026-11-20T12:00:00Z")
    for (const { ordinary } of untagged) expect(f.files(ordinary)).toBe(2)
  })

  it("does not let the stand-in for an unreadable backup push out an older copy", async () => {
    let broken = true
    const unread = "backup-2026-10-10-020000"
    const f = azure({ tiers: { retentionMonths: 1 }, limits: { candidates: 32, requests: 5_000, bytes: 10_000_000 }, override: (method, name) => broken && method === "GET" && name === `${BACKUP_CONTAINER}/${unread}/metadata.json` ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    const september = f.seed("2026-09-28T02:00:00Z"), early = f.seed("2026-10-05T02:00:00Z")
    f.seed("2026-10-10T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(september.ordinary)).toBe(2)
    broken = false
    await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    // October is past the window and readable now, so it takes the only place with its newest whole backup.
    expect(f.files(unread)).toBe(2)
    expect(f.files(early.ordinary)).toBe(0)
    expect(f.files(september.ordinary)).toBe(0)
  })

  it("deletes nothing when the settings change while the shared policy is looked up", async () => {
    const f = azure({
      days: 30,
      tiers: { retentionMonths: 1 },
      sharedRetention: async days => {
        await Promise.resolve()
        f.settings.days = 90
        return days
      },
    })
    const older = f.seed("2026-09-10T02:00:00Z")
    f.seed("2026-09-25T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(older.ordinary)).toBe(2)
  })

  it("keeps the previous complete month when the newer month has lost its large half", async () => {
    const f = azure({ tiers: { retentionMonths: 1 } })
    const june = f.seed("2026-06-25T02:00:00Z")
    const july = f.seed("2026-07-25T02:00:00Z", "mixed")
    for (const name of [...f.saved.keys()].filter(name => name.includes(july.large))) f.saved.delete(name)
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(2)
  })

  it("keeps an older month when a newer copy disappears during the final protection check", async () => {
    let checks = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, name, url) => {
      if (name === `list ${june.ordinary}/` && url.searchParams.has("include") && ++checks === 3) {
        f.saved.delete(f.key(`${july.ordinary}/DeviceCategories/one.json`))
      }
      return undefined
    } })
    const june = f.seed("2026-06-25T02:00:00Z"), july = f.seed("2026-07-25T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(checks).toBe(3)
    expect(f.files(july.ordinary)).toBe(1)
    expect(f.files(june.ordinary)).toBe(2)
  })

  it("keeps an expired backup that appeared after tier selection", async () => {
    let discoveries = 0
    let importId = ""
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, name, url) => {
      if (name === "list backup-" && url.searchParams.has("delimiter") && ++discoveries === 1) {
        importId = f.seed("2026-07-25T02:00:00Z").ordinary
      }
      return undefined
    } })
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(importId).toBe("backup-2026-07-25-020000")
    expect(f.files(importId)).toBe(2)
  })

  it("keeps the older full backup if the selected copy changes to partial before verification", async () => {
    let discoveries = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (_method, name, url) => {
      if (name === "list backup-" && url.searchParams.has("delimiter") && ++discoveries === 1) {
        const path = `${copy.ordinary}/metadata.json`
        const metadata = JSON.parse(f.saved.get(f.key(path))!.toString())
        f.write(path, { ...metadata, Scope: { Included: ["DeviceCategories"], Excluded: ["DeviceCompliancePolicies"] } })
      }
      return undefined
    } })
    const older = f.seed("2026-07-05T02:00:00Z"), copy = f.seed("2026-07-25T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(discoveries).toBe(1)
    expect(f.files(older.ordinary)).toBe(2)
  })

  it("keeps a transiently unreadable old copy when the newer copy is damaged", async () => {
    let manifestReads = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => {
      if (method === "GET" && name === `${BACKUP_CONTAINER}/${june.ordinary}/metadata.json` && ++manifestReads === 1) {
        return new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 })
      }
      return undefined
    } })
    const june = f.seed("2026-06-25T02:00:00Z"), july = f.seed("2026-07-25T02:00:00Z")
    f.saved.delete(f.key(`${july.ordinary}/DeviceCategories/one.json`))
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(2)
  })

  it("does not retry the first delete after the settings changed during the wait", async () => {
    let attempts = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => {
      if (method !== "DELETE" || !name.includes(june.ordinary) || ++attempts > 4) return undefined
      f.settings.tiers = { retentionMonths: 2 }
      return new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 })
    } })
    const june = f.seed("2026-06-25T02:00:00Z")
    f.seed("2026-07-25T02:00:00Z")
    vi.setSystemTime(new Date("2026-11-20T12:00:00Z"))
    const running = f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(logOf(await running)).toContain("The retention settings changed during cleanup")
    // The deletes of one backup start side by side, but none is sent again.
    expect(attempts).toBeLessThanOrEqual(2)
    expect(f.files(june.ordinary)).toBe(2)
  })

  it("keeps the previous month when its replacement is damaged during the first delete retry", async () => {
    let attempts = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => {
      if (method === "DELETE" && name.includes(june.ordinary) && ++attempts === 1) {
        f.saved.delete(f.key(`${july.ordinary}/DeviceCategories/one.json`))
        return new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 })
      }
      return undefined
    } })
    const june = f.seed("2026-06-25T02:00:00Z"), july = f.seed("2026-07-25T02:00:00Z")
    vi.setSystemTime(new Date("2026-11-20T12:00:00Z"))
    const running = f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    await vi.advanceTimersByTimeAsync(120_000)
    const job = await running
    expect(logOf(job)).toContain("storage did not confirm the first deletion")
    expect(attempts).toBeLessThanOrEqual(2)
    expect(f.files(june.ordinary)).toBe(2)
  })

  it("removes a backup in the next run after storage did not confirm the first deletion", async () => {
    let attempts = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => method === "DELETE" && name.includes(june.ordinary) && ++attempts === 1 ? new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 }) : undefined })
    const june = f.seed("2026-06-25T02:00:00Z"), july = f.seed("2026-07-25T02:00:00Z")
    vi.setSystemTime(new Date("2026-11-20T12:00:00Z"))
    const running = f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    await vi.advanceTimersByTimeAsync(120_000)
    await running
    expect(f.files(june.ordinary)).toBe(2)
    await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    expect(f.files(june.ordinary)).toBe(0)
    expect(f.files(july.ordinary)).toBe(2)
  })

  it.each(["large", "ordinary"] as const)("shows no monthly label while the %s half of a newer backup cannot be read", async (half) => {
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => {
      if (method === "GET" && name === f.key(`${mixed[half]}/metadata.json`)) return new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 })
      return undefined
    } })
    const mixed = f.seed("2026-07-25T02:00:00Z", "mixed")
    const older = f.seed("2026-07-05T02:00:00Z")
    const now = new Date("2026-11-20T12:00:00Z")
    const job = await f.run(now, [FOLDERS[0]!])
    expect(logOf(job)).toContain("Could not read 1 backup. Every backup from the same month or year was kept.")
    expect(f.files(older.ordinary)).toBe(2)
    expect((await labelled(f, now, 30, { retentionMonths: 1 })).get(older.ordinary)).toBeUndefined()
  })

  it("labels the copy cleanup keeps next to an export without large data and a backup dated in the future", async () => {
    const f = azure({ days: 7, tiers: { retentionMonths: 2 } })
    const now = new Date("2026-11-20T12:00:00Z")
    vi.setSystemTime(now)
    const whole = f.seed("2026-07-05T12:00:00Z", "mixed"), november = f.seed("2026-11-05T12:00:00Z"), future = f.seed("2026-11-25T12:00:00Z")
    const exported = f.seed("2026-07-25T12:00:00Z", "ordinary", { Export: { kind: "ordinary-only", reason: "An ordinary-only copy was requested.", omittedLargeTypes: [{ folder: "AuthorizationPolicy", reason: "Not included in this ordinary-only copy." }] } })
    expect([...(await labelled(f, now, 7, { retentionMonths: 2 })).keys()].sort()).toEqual([whole.ordinary, november.ordinary])
    await f.run(now)
    expect([whole, november, future, exported].map(backup => f.files(backup.ordinary))).toEqual([2, 2, 2, 0])
  })

  it("keeps an older copy while unread ownership leaves open whether a backup without a tenant counts", async () => {
    let denied = true
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => denied && method === "GET" && name === f.key(`${june.ordinary}/metadata.json`) ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    const june = f.seed("2026-06-05T12:00:00Z"), september = f.seed("2026-09-10T12:00:00Z")
    f.seed("2026-10-05T12:00:00Z")
    const untagged = f.seed("2026-10-30T12:00:00Z", "ordinary", {}, null)
    const job = await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(september.ordinary)).toBe(2)
    expect(f.files(untagged.ordinary)).toBe(2)
    expect(logOf(job)).toContain("Could not read 1 backup.")
    denied = false
    await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    expect(f.files(september.ordinary)).toBe(2)
    expect(f.files(june.ordinary)).toBe(0)
  })

  it("does not let an imported copy without its large data replace a whole mixed backup", async () => {
    const f = azure({ tiers: { retentionMonths: 1 } })
    const whole = f.seed("2026-07-05T12:00:00Z", "mixed")
    const exported = f.seed("2026-07-25T12:00:00Z", "ordinary", { Export: { kind: "ordinary-only", reason: "An ordinary-only copy was requested.", omittedLargeTypes: [{ folder: "AuthorizationPolicy", reason: "Not included in this ordinary-only copy." }] } })
    await f.run("2026-11-20T12:00:00Z")
    expect(f.files(whole.ordinary)).toBe(2)
    expect(f.files(whole.large)).toBe(3)
    expect(f.files(exported.ordinary)).toBe(0)
  })

  it("sees another tenant in a folder of an older runbook, like the history", async () => {
    const f = azure({ tiers: { retentionMonths: 1 } })
    const september = f.seed("2026-09-10T12:00:00Z")
    f.seed("2026-10-10T12:00:00Z", "ordinary", {}, null)
    f.write("2025-01-01_12-00-00/metadata.json", { TenantId: OTHER, Status: "Success" })
    const now = new Date("2026-11-20T12:00:00Z")
    vi.setSystemTime(now)
    expect([...(await labelled(f, now, 30, { retentionMonths: 1 })).keys()]).toEqual([september.ordinary])
    await f.run(now, [FOLDERS[0]!])
    expect(f.files(september.ordinary)).toBe(2)
  })

  it("does not give up a copy for one that lost its ownership marker meanwhile", async () => {
    let reads = 0
    const f = azure({ tiers: { retentionMonths: 1 }, override: (method, name) => {
      if (method === "GET" && name === f.key(`${october.ordinary}/${BACKUP_OWNER_FILE}`) && ++reads === 2) f.saved.delete(name)
      return undefined
    } })
    const september = f.seed("2026-09-10T12:00:00Z"), october = f.seed("2026-10-10T12:00:00Z", "ordinary", {}, null)
    f.write(`${october.ordinary}/${BACKUP_OWNER_FILE}`, { TenantId: TENANT })
    f.seed("2026-08-03T02:00:00Z", "ordinary", {}, OTHER)
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(reads).toBeGreaterThan(1)
    expect(f.files(september.ordinary)).toBe(2)
  })

  it.each([["months", { retentionMonths: 1 }], ["years", { retentionYears: 1 }]] as const)("gives up no copy by %s when the saved period becomes Forever but the plan allows 30 days", async (_name, numbers) => {
    const f = azure({ tiers: { ...savedRetentionPolicy({ retentionDays: 90, ...numbers }) } })
    const older = f.seed("retentionMonths" in numbers ? "2026-07-15T12:00:00Z" : "2024-07-15T12:00:00Z"), newer = f.seed("retentionMonths" in numbers ? "2026-10-15T12:00:00Z" : "2025-12-20T12:00:00Z")
    const now = "retentionMonths" in numbers ? "2026-12-01T12:00:00Z" : "2026-02-01T12:00:00Z"
    await f.run(now, [FOLDERS[0]!])
    expect([older, newer].map(backup => f.files(backup.ordinary))).toEqual([2, 2])
    f.settings.tiers = savedRetentionPolicy({ retentionDays: 0, ...numbers })
    await f.run(new Date(Date.parse(now) + 3_600_000), [FOLDERS[0]!])
    expect([older, newer].map(backup => f.files(backup.ordinary))).toEqual([2, 2])
  })

  it("removes expired item-only retries while copies are kept", async () => {
    const f = azure({ tiers: { retentionMonths: 6 } })
    const july = f.seed("2026-07-25T02:00:00Z")
    const retry = "backup-retry-2026-07-26-020000"
    f.write(`${retry}/DeviceCategories/one.json`, policy)
    f.write(`${retry}/metadata.json`, { BackupFolder: retry, TenantId: TENANT, RunId: "retry", RetryOf: "run", Status: "Success", Failures: 0, Items: { "DeviceCategories/one": { file: "one.json", sha256: sha256(policy) } }, ItemCounts: { DeviceCategories: 1, TotalPolicies: 1 } })
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(retry)).toBe(0)
    expect(f.files(july.ordinary)).toBe(2)
  })

  it("leaves other tenants alone and does not count their backups or those that name no tenant", async () => {
    const f = azure({ tiers: { retentionMonths: 1 } })
    const own = f.seed("2026-07-05T02:00:00Z"), foreign = f.seed("2026-07-25T02:00:00Z", "ordinary", {}, OTHER), untagged = f.seed("2026-07-20T02:00:00Z", "ordinary", {}, null)
    const expired = f.seed("2026-07-01T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    for (const folder of [own, foreign, untagged]) expect(f.files(folder.ordinary)).toBe(2)
    expect(f.files(expired.ordinary)).toBe(0)
  })

  it("finishes a deletion that already removed files and drops a planned one of a copy", async () => {
    let refuse = true
    const target = "backup-2026-07-25-020000"
    const f = azure({ tiers: {}, override: (method, name) => refuse && method === "DELETE" && name.includes(target) && name.endsWith("metadata.json") ? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", { status: 403 }) : undefined })
    f.seed("2026-07-25T02:00:00Z")
    await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
    expect(f.files(target)).toBe(1)
    refuse = false
    const kept = f.seed("2026-07-05T02:00:00Z")
    f.settings.tiers = { retentionMonths: 3 }
    const resumed = await f.run("2026-11-20T13:00:00Z", [FOLDERS[0]!])
    expect(logOf(resumed)).toContain("Kept 1 older backup for monthly or yearly retention.")
    expect(logOf(resumed)).not.toContain("could not be verified")
    expect(f.files(target)).toBe(0)
    expect(f.files(kept.ordinary)).toBe(2)

    const key = `${TENANT}/contoso/false`
    const names = [`${kept.ordinary}/metadata.json`, `${kept.ordinary}/DeviceCategories/one.json`]
    f.progress.set(key, JSON.stringify({ reviews: {}, deletions: { [`${kept.ordinary}/`]: { prefixes: [`${kept.ordinary}/`], remnant: false, folders: ["DeviceCategories"], untagged: false, remaining: Object.fromEntries(names.map(name => [name, '"planned"'])), deleted: [] } } }))
    await f.run("2026-11-20T14:00:00Z", [FOLDERS[0]!])
    expect(f.files(kept.ordinary)).toBe(2)
    expect(f.progress.get(key) ?? "").not.toContain("deletions")
  })
})

it.each([true, false])("respects desktop follower status before governed cleanup (follower %s)", async follower => {
  const main = readFileSync("src/main/index.ts", "utf8")
  const start = main.indexOf("async (id, account) =>", main.indexOf("governedRetention:"))
  const governedRetention = runInNewContext(main.slice(start, main.indexOf(" : undefined,", start)), {
    azureSettings: { follower: (id: string, account: string) => follower && id === TENANT && account === "contoso" },
    gate: { status: async () => ({ account: "contoso", stagingPending: false, retentionDays: 30 }), check: async () => {} },
    inRecovery: () => false, safetyWorkloads: () => undefined, isLocalAccount: () => false,
  })
  const f = azure({ days: 0, governedRetention })
  const older = f.seed("2026-09-10T02:00:00Z")
  f.seed("2026-09-25T02:00:00Z")
  await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
  expect(f.calls.filter(call => call.startsWith("DELETE ") && call.includes(older.ordinary)).length).toBe(follower ? 0 : 2)
  expect(f.files(older.ordinary)).toBe(follower ? 2 : 0)
})

it.each(["joined", "disconnect", "damaged"])("protects queued follower backups with three copy destinations (%s)", async scenario => {
  const store = memoryStore()
  const modules = new ModuleSettings(store), scopes = new BackupScopes(store)
  const policy = { schedule: null, retentionDays: 30, retentionMonths: 0, retentionYears: 0 }
  const azureSettings = new AzureSettings({
    store, modules, scopes,
    authorize: async () => {}, connection: () => ({ account: "contoso", clientId: CLIENT, homeAccountId: "admin" }),
    policy: () => policy, token: async () => "fixture",
    fetch: async () => Response.json({
      version: 1, tenant: TENANT, account: "contoso", revision: 1, updated: new Date().toISOString(), owner: OTHER,
      coverage: { scope: scopes.get(TENANT).scope, selection: modules.selection(TENANT) }, policy,
    }, { headers: { etag: '"first"' } }),
    changed: () => {}, audit: (_, change) => change(), busy: () => false,
  })
  const name = "azureBackupChoices." + TENANT.toLowerCase() + ".contoso"
  const preview = await azureSettings.run(TENANT, { action: "review" })
  expect(await azureSettings.run(TENANT, { action: "accept", review: preview.preview!.id })).toMatchObject({ enabled: true, owner: false })
  if (scenario === "damaged") store.set(name, "null")
  const ids = ["first", "second", "third"]
  const { hooks, destinations } = desktopRetention(azureSettings, () => {
    if (scenario === "disconnect") void azureSettings.run(TENANT, { action: "disconnect" })
  }, ids)
  const governedRetention = vi.fn(async () => 30)
  const staged = vi.fn()
  const main = readFileSync("src/main/index.ts", "utf8")
  const retentionDays = runInNewContext(main.match(/retentionDays: (tenant => azureSettings\.follower[\s\S]*?),\n    retentionTiers:/)![1]!, {
    azureSettings, tenantProfile: () => ({ storageAccountName: "contoso" }), backupAccess: { retentionDays: () => 30 },
  })
  const f = azure({ retentionDays, tiers: { retentionMonths: 1 }, governedRetention, ...hooks,
    prepareCopy: intent => staged(destinations.get(intent.jobId)),
  })
  const older = f.seed("2026-09-10T02:00:00Z", "mixed")
  f.seed("2026-09-25T02:00:00Z", "mixed")
  const job = await f.run("2026-11-20T12:00:00Z")
  expect(destinations.get(job.id)).toEqual(ids)
  expect(staged).toHaveBeenCalledExactlyOnceWith(ids)
  expect(azureSettings.follower(TENANT, "contoso")).toBe(scenario !== "disconnect")
  expect(retentionDays(TENANT)).toBe(scenario === "disconnect" ? 30 : 0)
  const reason = "this profile does not manage Azure cleanup"
  expect(job.log.filter(line => line.includes(reason))).toHaveLength(1)
  expect(job.results?.notices.filter(notice => notice.message.includes(reason))).toHaveLength(1)
  expect(governedRetention).not.toHaveBeenCalled()
  expect(f.calls.filter(call => call.startsWith("DELETE "))).toEqual([])
  expect(f.files(older.ordinary)).toBe(2)
  expect(f.files(older.large)).toBe(3)
})

it("stops cleanup if a different publisher is discovered after the retention review starts", async () => {
  let held = false
  const f = azure({
    retentionRevoked: () => held,
    governedRetention: async () => 30,
    override: (method, name) => {
      if (method === "GET" && name.startsWith("list backup-")) held = true
      return undefined
    },
  })
  const older = f.seed("2026-09-10T02:00:00Z")
  f.seed("2026-09-25T02:00:00Z")
  await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
  expect(held).toBe(true)
  expect(f.calls.filter(call => call.startsWith("DELETE "))).toEqual([])
  expect(f.files(older.ordinary)).toBe(2)
})

it("keeps the manifest when the publisher changes after the first payload deletion", async () => {
  let revoked = false
  const f = azure({
    retentionRevoked: () => revoked,
    override: method => { if (method === "DELETE") revoked = true; return undefined },
  })
  const older = f.seed("2026-09-10T02:00:00Z")
  f.seed("2026-09-25T02:00:00Z")
  await f.run("2026-11-20T12:00:00Z", [FOLDERS[0]!])
  expect(f.calls.filter(call => call.startsWith("DELETE "))).toHaveLength(1)
  expect(f.saved.has(f.key(older.ordinary + "/metadata.json"))).toBe(true)
})

it.each([
  ["unconfirmed", false, "publisher could not be confirmed"],
  ["follower", false, "this profile does not manage Azure cleanup"],
  ["unconfirmed", true, "Backup Reader cannot delete"],
  [true, false, "secondary copies await staging"],
] as const)("explains cleanup holds in the log and history (%s, reader %s)", async (hold, reader, message) => {
  const f = azure({ holdRetention: () => hold, reader })
  const job = await f.run("2026-11-20T12:00:00Z", ["DeviceCategories"])
  expect(logOf(job)).toContain(message)
  expect(job.results?.notices).toContainEqual({ level: "info", message: expect.stringContaining(message) })
  if (hold !== true) expect(logOf(job)).not.toContain("secondary copies await staging")
  expect(f.calls.filter(call => call.startsWith("DELETE "))).toEqual([])
})

it("does not label a profile that keeps every backup as a follower", async () => {
  const job = await azure({ days: 0 }).run("2026-11-20T12:00:00Z", ["DeviceCategories"])
  expect(logOf(job)).not.toContain("this profile does not manage Azure cleanup")
})
