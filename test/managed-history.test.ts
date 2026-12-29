import { createHash } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { historyBroker } from "../src/main/managed-backup/broker"
import { HistoryReader } from "../src/main/managed-backup/history"
import { BACKUP_CONTAINER as container, MAX_BACKUP_ARCHIVE_BYTES } from "../src/shared/constants"
import { LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"
import { effectiveRights, WORKLOADS, type HistoryRequest } from "../src/shared/managed-access"
import { listBlobPages } from "../src/portal/lib/storage/list"

const tenant = "tenant", actor = "first", folder = "backup-2026-04-04-010101"
const rights = effectiveRights(["restoreOperator", "auditor"].map(role => ({ sid: actor,
  role: role as "restoreOperator" | "auditor", workloads: WORKLOADS })), [actor])
const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

async function simulate<T>(work: Promise<T>) {
  let finished = false
  void work.then(() => { finished = true }, () => { finished = true })
  for (let i = 0; i < 5000 && !finished; i++) await vi.advanceTimersToNextTimerAsync()
  expect(finished).toBe(true)
  return work
}

function fixture(files: Map<string, string>, latency: number, mbps: number, names: string[] = [], cold = 0) {
  let active = 0, peak = 0, exchanges = 0, longest = 0, linkFree = 0
  const started = Date.now()
  const reads: string[] = []
  const broker = historyBroker(tenant, "example", async (input, init) => {
    const url = new URL(String(input))
    const path = url.pathname.split("/").slice(2).join("/")
    const start = Number(url.searchParams.get("marker"))
    const tag = url.searchParams.has("delimiter") ? "BlobPrefix" : "Blob"
    const text = path ? files.get(path)! : "<EnumerationResults>" +
      names.slice(start, start + 32).map(name => `<${tag}><Name>${name}</Name></${tag}>`).join("") +
      `<NextMarker>${start + 32 < names.length ? start + 32 : ""}</NextMarker></EnumerationResults>`
    reads.push(path)
    peak = Math.max(peak, ++active)
    // All requests share one link. Response bodies queue behind earlier transfers.
    linkFree = Math.max(linkFree, Date.now() + latency) + Math.ceil(Buffer.byteLength(text) * 8 / (mbps * 1000))
    await delay(linkFree - Date.now())
    active--
    init?.signal?.throwIfAborted()
    return new Response(text)
  }, async () => { if (cold) { const wait = cold; cold = 0; await delay(wait) } return "" })
  const reader = new HistoryReader(async query => {
    exchanges++
    const start = Date.now()
    const result = await broker(query, rights, actor)
    longest = Math.max(longest, Date.now() - start)
    return result
  })
  function report(label: string) {
    console.log(label, { exchanges, elapsed: Date.now() - started, longest, peak, requests: reads.length })
    expect(longest).toBeLessThanOrEqual(450)
    expect(peak).toBeLessThanOrEqual(4)
  }
  return { reader, reads, report }
}

it.each([[32, 100], [100, 100], [500, 100], [32, 250], [100, 250], [500, 250], [32, 40, 158 * 1024], [32, 250, 0, true]] as const)(
  "lists %i backups at %i ms, manifest bytes %i, audit %s", async (count, latency, size: number = 0, audit: boolean = false) => {
    const files = new Map<string, string>()
    const names = Array.from({ length: count }, (_, i) => {
      if (audit) {
        const name = `2026/01/01/audit-log-20260101-event-${i}.json`
        files.set(name, JSON.stringify({ entries: [{ id: String(i), eventType: "BACKUP_COMPLETED", action: "Complete backup", user: { tenantId: tenant }, resource: { type: "backup" } }] }))
        return name
      }
      const id = "backup-2026-01-01-" + new Date(i * 1000).toISOString().slice(11, 19).replaceAll(":", "")
      files.set(id + "/metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: id, filler: "x".repeat(size) }))
      return id + "/"
    })
    const { reader, report, reads } = fixture(files, latency, 20, names)
    const xml = await simulate(listBlobPages("https://example.test/?" + (audit ? "" : "delimiter=/"), "", undefined, async input => {
      const params = new URL(String(input)).searchParams
      return reader.list(audit ? "audit-logs" : container, params, params.get("marker")?.slice(8) || undefined)
    }))
    expect([...xml.matchAll(/<Name>([^<]+)<\/Name>/g)].map(row => row[1])).toEqual(names)
    expect(reads.filter(Boolean)).toHaveLength(count)
    report([count, latency, size, audit].join("/"))
  })

it("downloads a 32 MiB file once at 25 Mbit/s, including cold token acquisition", async () => {
  const name = folder + "/DeviceConfigurations/one.json"
  const text = '"' + "a".repeat(MAX_BACKUP_ARCHIVE_BYTES - 2) + '"'
  const metadata = { TenantId: tenant, BackupFolder: folder, Items: { "DeviceConfigurations/one": { file: "one.json", sha256: sha(text) } } }
  const { reader, reads, report } = fixture(new Map([[folder + "/metadata.json", JSON.stringify(metadata)], [name, text]]), 100, 25, [], 4500)
  const response = await simulate(reader.read(container, name, true))
  expect(sha(await response.text())).toBe(sha(text))
  expect(reads).toEqual([folder + "/metadata.json", name])
  report("32 MiB")
})

it("verifies 101 relationship shards once and checks subsequent reads against their individual hashes", async () => {
  const id = folder.replace("backup-", "backup-large-"), root = "payload/" + id + "/"
  const index = "_index/Groups/000000.json"
  const relation = root + "_relations/Groups/one/members/"
  const files = new Map<string, string>()
  const hash = createHash("sha256")
  for (let i = 0; i < 101; i++) {
    const values = Array.from({ length: 1000 }, (_, j) => String(i * 1000 + j).padStart(6, "0"))
    for (const value of values) hash.update(JSON.stringify(value) + "\n")
    files.set(relation + String(i).padStart(6, "0") + ".json", JSON.stringify(values))
  }
  const parent = JSON.stringify({ id: "one", members: { format: "sorted-id-shards-v1", complete: true, hash: hash.digest("hex"), count: 101000, shards: 101 } })
  const rows = JSON.stringify([{ id: "one", file: "one.json", hash: "a".repeat(22), sha256: sha(parent) }])
  files.set(root + index, rows)
  files.set(root + "Groups/one.json", parent)
  files.set(id + "/metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: id, LargeIndexHashes: { [index]: sha(rows) },
    LargeItems: { Groups: { version: 1, complete: true, count: 1, shards: 1 } } }))
  const { reader, reads, report } = fixture(files, 250, 25)
  const read = (part: string) => simulate(reader.read(LARGE_BACKUP_CONTAINER, relation + part + ".json", true))
  expect(await (await read("000100")).text()).toBe(files.get(relation + "000100.json"))
  expect(await (await read("000001")).text()).toBe(files.get(relation + "000001.json"))
  expect(reads.filter(path => path.startsWith(relation))).toHaveLength(102)
  report("101 shards and second read")
  files.set(relation + "000001.json", "[]")
  await expect(read("000001")).rejects.toThrow()
})

it("bounds stalled work, lets another SID proceed, rejects changed rights and cancels abandoned operations", async () => {
  const shutdown = new AbortController()
  const signals: AbortSignal[] = []
  const broker = historyBroker(tenant, "example", async (url, init) => {
    if (String(url).includes("prefix=fast")) return new Response("<EnumerationResults></EnumerationResults>")
    signals.push(init!.signal!)
    return new Promise(() => {})
  }, async () => "", undefined, shutdown.signal)
  const query: HistoryRequest = { operation: "list", container }
  const slow = () => simulate(broker(query, rights, actor))
  const first = await slow()
  if (!("continuation" in first)) throw new Error("Missing continuation")
  await slow()
  await slow()
  await expect(broker(query, rights, actor)).resolves.toEqual({ retry: "busy" })
  await expect(broker({ ...query, ...first }, rights, "other")).resolves.toEqual({ retry: "expired" })
  expect(await broker({ ...query, prefix: "fast" }, rights, "other")).toEqual({ entries: [] })
  await expect(broker({ ...query, ...first }, {}, actor)).rejects.toMatchObject({ code: "denied" })
  expect(signals[0]!.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(signals.every(signal => signal.aborted)).toBe(true)
  const changed = await slow()
  await expect(broker({ ...query, ...changed, prefix: "fast" }, rights, actor)).rejects.toMatchObject({ code: "denied" })
  await slow()
  shutdown.abort()
  expect(signals.every(signal => signal.aborted)).toBe(true)
})

it("returns a completed batch prefix and stops polling a hanging read on abort", async () => {
  const broker = historyBroker(tenant, "example", async url => String(url).includes(folder)
    ? Response.json({ TenantId: tenant, BackupFolder: folder }) : new Promise(() => {}), async () => "")
  const names = [folder + "/metadata.json", "backup-2026-03-01-010101/metadata.json"]
  const page = await simulate(broker({ operation: "batch", names, container }, rights, actor))
  expect("files" in page && page.files.length).toBe(1)
  const send = vi.fn((query: HistoryRequest) => broker(query, rights, actor))
  const abort = new AbortController()
  const read = new HistoryReader(send).read(container, names[1]!, true, abort.signal)
  await vi.advanceTimersByTimeAsync(750)
  abort.abort()
  await expect(read).rejects.toMatchObject({ name: "AbortError" })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ cancel: true, continuation: expect.any(String) })
})

it("never resumes an original transfer with viewer rights and expires cached bytes", async () => {
  const text = JSON.stringify({ password: "a".repeat(256 * 1024) })
  const name = folder + "/DeviceConfigurations/one.json"
  const metadata = { TenantId: tenant, BackupFolder: folder, Items: { "DeviceConfigurations/one": { file: "one.json", sha256: sha(text) } } }
  const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith("metadata.json") ? Response.json(metadata) : new Response(text))
  const broker = historyBroker(tenant, "example", fetcher, async () => "")
  const query = { operation: "get", container, name } as const
  const first = await broker(query, rights, actor)
  if (!("data" in first) || !first.next) throw new Error("Missing file")
  const next = { ...query, digest: first.digest, offset: first.next }
  const viewer = effectiveRights([{ role: "viewer", sid: actor, workloads: WORKLOADS }], [actor])
  await expect(broker(next, viewer, actor)).rejects.toMatchObject({ code: "unverified" })
  expect(fetcher).toHaveBeenCalledTimes(4)
  await broker(next, rights, actor)
  expect(fetcher).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(60_000)
  await broker(next, rights, actor)
  expect(fetcher).toHaveBeenCalledTimes(6)
})

it("bounds operation slots globally as well as by caller", async () => {
  const shutdown = new AbortController()
  const broker = historyBroker(tenant, "example", async () => new Promise(() => {}), async () => "", undefined, shutdown.signal)
  const list = (sid: string) => broker({ operation: "list", container }, rights, sid)
  const pending = Promise.all(Array.from({ length: 12 }, (_, i) => list(String(i))))
  await vi.advanceTimersByTimeAsync(450)
  const active = await pending
  expect(active.every(page => "continuation" in page)).toBe(true)
  await expect(list("extra")).resolves.toEqual({ retry: "busy" })
  shutdown.abort()
})

it("reclaims only the caller's abandoned operation and treats foreign and expired IDs alike", async () => {
  const signals: AbortSignal[] = []
  const shutdown = new AbortController()
  const broker = historyBroker(tenant, "example", async (_, init) => {
    signals.push(init!.signal!)
    return new Promise(() => {})
  }, async () => "", undefined, shutdown.signal)
  const query = { operation: "list", container } as const
  const start = () => simulate(broker(query, rights, actor))
  const first = await start()
  if (!("continuation" in first)) throw new Error()
  const poll = { ...query, ...first }
  await broker({ ...poll, cancel: true }, rights, "other")
  expect(signals[0]!.aborted).toBe(false)
  const reordered = Object.fromEntries(Object.entries(rights).reverse().map(([key, scopes]) => [key, [...scopes].reverse()]))
  expect(await simulate(broker(poll, reordered, actor))).toEqual(first)
  await start()
  await start()
  expect(await broker(query, rights, actor)).toEqual({ retry: "busy" })
  await vi.advanceTimersByTimeAsync(5000)
  expect(await start()).toHaveProperty("continuation")
  expect(signals.map(signal => signal.aborted)).toEqual([true, false, false, false])
  expect(await broker(poll, rights, actor)).toEqual({ retry: "expired" })
  shutdown.abort()
})

it("cancels both desktop reads, immediately restarts and retries a busy poll without losing its ID", async () => {
  const abort = new AbortController()
  const signals: AbortSignal[] = []
  const broker = historyBroker(tenant, "example", async (_, init) => {
    signals.push(init!.signal!)
    return new Promise(() => {})
  }, async () => "")
  const reader = new HistoryReader(query => broker(query, rights, actor))
  const pending = Promise.allSettled([1, 2].map(() => reader.list(container, new URLSearchParams(), undefined, abort.signal)))
  await vi.advanceTimersByTimeAsync(500)
  abort.abort()
  expect((await pending).every(row => row.status === "rejected")).toBe(true)
  expect(signals.map(signal => signal.aborted)).toEqual([true, true])
  const calls: (string | undefined)[] = []
  const restart = new HistoryReader(async query => {
    calls.push(query.continuation)
    switch (calls.length) {
      case 1: return { retry: "busy" }
      case 2: return { continuation: "operation" }
      case 3: return { retry: "busy" }
      case 4: return { retry: "expired" }
      default: return { entries: [] }
    }
  })
  expect((await simulate(restart.list(container, new URLSearchParams()))).ok).toBe(true)
  expect(calls).toEqual([undefined, undefined, "operation", "operation", undefined])
})
it("lists and opens 100 manifests of 1,000 items at 100 ms without downloading payloads", async () => {
  const files = new Map<string, string>()
  const snapshot = JSON.stringify({ id: "one", displayName: "Example" })
  const items = Object.fromEntries(Array.from({ length: 1000 }, (_, i) =>
    ["DeviceConfigurations/" + i, { file: i + ".json", hash: "a".repeat(22), sha256: sha(snapshot) }]))
  const names = Array.from({ length: 100 }, (_, i) => {
    const id = "backup-2026-01-01-" + new Date(i * 1000).toISOString().slice(11, 19).replaceAll(":", "")
    files.set(id + "/metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: id, Status: "Success", Items: items }))
    return id + "/"
  })
  const { reader, report, reads } = fixture(files, 100, 20, names)
  const xml = await simulate(listBlobPages("https://example.test/?delimiter=/", "", undefined, async input => {
    const params = new URL(String(input)).searchParams
    return reader.list(container, params, params.get("marker")?.slice(8) || undefined)
  }))
  const listed = [...xml.matchAll(/<Name>([^<]+)<\/Name>/g)].map(row => row[1]!)
  expect(listed).toEqual(names)
  for (let i = 0; i < listed.length; i += 4) {
    const responses = await simulate(Promise.all(listed.slice(i, i + 4).map(name => reader.read(container, name + "metadata.json", false))))
    for (const response of responses) expect(Object.keys((await response.json()).Items)).toHaveLength(1000)
  }
  report("100 x 1000, list and manifests")
  expect(reads).toHaveLength(204)
  expect(reads.every(path => !path || path.endsWith("/metadata.json"))).toBe(true)
}, 60000)
