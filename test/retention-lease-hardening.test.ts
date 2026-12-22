import { spawnSync } from "node:child_process"
import { containerProperties } from "./fixtures/container-properties"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BackupEngine } from "../src/main/backup/engine"
import { readRetentionProgress, type RetentionProgressStore } from "../src/main/backup/retention-progress"
import { legacyAzureReader, legacyRecoveryFingerprint, registerStorageToken } from "../src/main/storage/azure-seal"
import { handleLocalBlobRequest, localAccountFromUrl } from "../src/main/storage/blob-emulator"
import { BlobLeaseConflictError, BlobLeaseUnsupportedError, LocalBlobStore, type ProcessInfoReader } from "../src/main/storage/local-blob-store"
import { backupBlobName, backupContainer, LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"
import { BACKUP_CONTAINER, BACKUP_OWNER_FILE, localStorageAccountName } from "../src/shared/constants"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { memoryStore, withServerDate } from "./helpers"

const TENANT = "11111111-1111-1111-1111-111111111111"
const OTHER_TENANT = "22222222-2222-2222-2222-222222222222"
const MASTER = Buffer.alloc(32, 4)
const NOW = new Date("2026-10-12T12:00:00Z")
const OWNER = { Source: "TenuVault Desktop", TenantId: TENANT }
const OLD_ITEM = { id: "old" }
const SECOND_ITEM = { id: "second" }
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const ONE_ITEM_MANIFEST = {
  TenantId: TENANT,
  Status: "Success",
  Failures: 0,
  Scope: { Included: ["DeviceConfigurations"] },
  Items: {
    "DeviceConfigurations/old": { file: "Old.json", sha256: sha256(OLD_ITEM) },
  },
  ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 },
}
const TWO_ITEM_MANIFEST = {
  TenantId: TENANT,
  Status: "Success",
  Failures: 0,
  Scope: { Included: ["DeviceConfigurations"] },
  Items: {
    "DeviceConfigurations/old": { file: "Old.json", sha256: sha256(OLD_ITEM) },
    "DeviceConfigurations/second": { file: "Second.json", sha256: sha256(SECOND_ITEM) },
  },
  ItemCounts: { DeviceConfigurations: 2, TotalPolicies: 2 },
}
const DEVICE_CONFIG_SCOPE = {
  excluded: INTUNE_TYPES.filter(type => type.folder !== "DeviceConfigurations").map(type => type.folder),
}

function setupAzure(options: {
  count?: number
  progress?: RetentionProgressStore
  limits?: { candidates: number; requests: number; bytes: number }
  payloadPadding?: string
  override?: (url: URL, request: Request) => Response | Promise<Response> | undefined
} = {}) {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  const saved = new Map<string, Buffer>()
  const etags = new Map<string, string>()
  let revision = 0
  const calls: Array<{ name: string; request: Request }> = []
  const etagOf = (name: string) => etags.get(name) ?? (saved.has(name) ? `"${createHash("sha256").update(saved.get(name)!).digest("hex")}"` : '"missing"')
  const writeBlob = (name: string, body: Buffer) => {
    saved.set(name, body)
    etags.set(name, `"v${++revision}-${createHash("sha256").update(body).digest("hex").slice(0, 12)}"`)
  }
  const wireFetch: typeof fetch = async (input, init) => {
    const sent = new Request(input, init)
    const url = new URL(sent.url)
    const container = url.pathname.split("/")[1] ?? ""
    const rawName = decodeURIComponent(url.pathname.slice(`/${container}/`.length))
    const name = container === LARGE_BACKUP_CONTAINER && rawName.startsWith("payload/") ? rawName.slice("payload/".length) : rawName
    const key = `${container}/${rawName}`
    calls.push({ name, request: sent })
    const overridden = options.override?.(url, sent)
    if (overridden) return overridden
    if (url.hostname === "graph.microsoft.com") {
      if (url.pathname.endsWith("/deviceCompliancePolicies")) return Response.json({ value: [] })
      if (url.pathname.endsWith("/deviceConfigurations")) {
        return Response.json({ value: Array.from({ length: options.count ?? 1 }, (_, index) => ({ id: `p${index}`, displayName: `Policy ${index}`, ...(options.payloadPadding ? { padding: options.payloadPadding } : {}) })) })
      }
      return Response.json({ id: url.pathname.split("/").at(-1), assignments: [], ...(options.payloadPadding ? { padding: options.payloadPadding } : {}) })
    }
    const properties = containerProperties(url, sent.method)
    if (properties) return properties
    if (url.searchParams.get("comp") === "list") {
      const prefix = url.searchParams.get("prefix") ?? ""
      const delimiter = url.searchParams.get("delimiter")
      const names = [...saved.keys()]
        .filter(stored => stored.startsWith(`${container}/`))
        .map(stored => stored.slice(container.length + 1))
        .filter(stored => stored.startsWith(prefix))
      const entries = delimiter
        ? [...new Set(names.map(stored => {
            const rest = stored.slice(prefix.length)
            const cut = rest.indexOf(delimiter)
            return cut >= 0 ? prefix + rest.slice(0, cut + delimiter.length) : stored
          }))].map(stored => stored.endsWith(delimiter)
            ? `<BlobPrefix><Name>${stored}</Name></BlobPrefix>`
            : `<Blob><Name>${stored}</Name><Properties><Etag>${etagOf(`${container}/${stored}`)}</Etag></Properties></Blob>`)
        : names.map(stored => `<Blob><Name>${stored}</Name><Properties><Content-Length>${saved.get(`${container}/${stored}`)!.byteLength}</Content-Length><Etag>${etagOf(`${container}/${stored}`)}</Etag></Properties></Blob>`)
      return new Response(`<EnumerationResults><Blobs>${entries.join("")}</Blobs><NextMarker /></EnumerationResults>`)
    }
    if (sent.method === "PUT") {
      if (!url.search) writeBlob(key, Buffer.from(await sent.arrayBuffer()))
      return new Response(null, { status: 201, headers: { etag: etagOf(key) } })
    }
    if (sent.method === "DELETE") {
      const ifMatch = sent.headers.get("if-match")
      if (saved.has(key) && ifMatch && ifMatch !== etagOf(key)) {
        return new Response(null, { status: 412, headers: { "x-ms-error-code": "ConditionNotMet" } })
      }
      saved.delete(key)
      etags.delete(key)
      return new Response(null, { status: 202 })
    }
    if (!saved.has(key)) return new Response(null, { status: 404 })
    return new Response(sent.method === "HEAD" ? null : new Uint8Array(saved.get(key)!), { status: 200, headers: { etag: etagOf(key) } })
  }
  registerStorageToken("token", TENANT)
  const keys = [MASTER]
  const fetch = legacyAzureReader(async (input, init) => {
    const response = await wireFetch(input, init)
    return !response.headers.has("date") ? withServerDate(response, new Date()) : response
  }, () => keys)
  const progress = options.progress ?? memoryStore()
  const createEngine = () => new BackupEngine({
    fetch,
    getToken: async () => { registerStorageToken("token", TENANT); return "token" },
    retentionDays: () => 30,
    retentionLimits: options.limits,
    retentionProgress: progress,
    recoveryKeyFingerprint: () => legacyRecoveryFingerprint(keys),
  })
  const keyOf = (logical: string) => `${backupContainer(logical)}/${backupBlobName(logical)}`
  const seed = (logical: string, value: unknown) => {
    const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value))
    writeBlob(keyOf(logical), body)
  }
  const has = (logical: string) => saved.has(keyOf(logical))
  const etag = (logical: string) => etagOf(keyOf(logical))
  const seedExpired = (prefix: string, twoItems = false) => {
    seed(`${prefix}DeviceConfigurations/Old.json`, OLD_ITEM)
    if (twoItems) seed(`${prefix}DeviceConfigurations/Second.json`, SECOND_ITEM)
    seed(`${prefix}${BACKUP_OWNER_FILE}`, OWNER)
    seed(`${prefix}metadata.json`, twoItems ? TWO_ITEM_MANIFEST : ONE_ITEM_MANIFEST)
  }
  return { createEngine, engine: createEngine(), saved, calls, seed, has, etag, keyOf, seedExpired, progress, keys }
}

async function runJob(engine: BackupEngine) {
  const job = engine.start({ tenantId: TENANT, clientId: "client", storageAccountName: "contoso", scope: DEVICE_CONFIG_SCOPE })
  await engine.waitForJob(job)
  await vi.advanceTimersByTimeAsync(0)
  expect(job.status, job.log.join("\n")).toBe("Completed")
  return job
}

const tempRoots: string[] = []
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("Item 1: retention lease renewal and expiry safety", () => {
  it("tracks each lease expiry from acquire time so slow acquisition renews early leases before they lapse", async () => {
    const expired = "backup-2026-08-01-020000/"
    const active = new Map<string, { id: string; expiresAt: number }>()
    const renewed: Array<{ name: string; at: number }> = []
    let expiredSeenDuringDelete = false
    let acquireCount = 0

    const ctx = setupAzure({
      count: 1,
      override: (url, req) => {
        const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") {
            const idx = ++acquireCount
            const delay = idx === 1 ? 0 : 25_000
            const durationMs = Number(req.headers.get("x-ms-lease-duration") ?? "60") * 1000
            const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${idx}`
            const acquiredAt = Date.now()
            return new Promise<Response>(resolve => setTimeout(() => {
              active.set(name, { id, expiresAt: acquiredAt + durationMs })
              resolve(new Response(null, { status: 201, headers: { "x-ms-lease-id": id } }))
            }, delay))
          }
          const held = active.get(name)
          const id = req.headers.get("x-ms-lease-id") ?? ""
          if (!held || held.id !== id || held.expiresAt <= Date.now()) {
            return new Response(null, { status: 412, headers: { "x-ms-error-code": "LeaseIdMismatchWithLeaseOperation" } })
          }
          if (action === "renew") {
            held.expiresAt = Date.now() + 60_000
            renewed.push({ name, at: Date.now() })
            return new Response(null, { status: 200, headers: { "x-ms-lease-id": id } })
          }
          if (action === "release") {
            active.delete(name)
            return new Response(null, { status: 200 })
          }
        }
        if (req.method === "DELETE" && name.startsWith(expired)) {
          return new Promise<Response>(resolve => setTimeout(() => {
            const nowMs = Date.now()
            for (const lease of active.values()) {
              if (lease.expiresAt <= nowMs) expiredSeenDuringDelete = true
            }
            ctx.saved.delete(ctx.keyOf(name))
            resolve(new Response(null, { status: 202 }))
          }, 15_000))
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    const startMs = Date.now()
    const done = runJob(ctx.engine)
    await vi.advanceTimersByTimeAsync(120_000)
    await done

    expect(expiredSeenDuringDelete).toBe(false)
    expect(renewed.some(entry => entry.at - startMs < 60_000)).toBe(true)
    expect(ctx.has(`${expired}metadata.json`)).toBe(false)
    expect(active.size).toBe(0)
  })

  it("reschedules the renewal chain when the timer overlaps an in-flight ensureFresh renewal", async () => {
    const expired = "backup-2026-08-01-020000/"
    const active = new Map<string, { id: string; expiresAt: number }>()
    let renewCount = 0
    let deleteCount = 0
    let expiredSeenDuringDelete = false

    const ctx = setupAzure({
      count: 1,
      override: (url, req) => {
        const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") {
            const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${active.size + 1}`
            active.set(name, { id, expiresAt: Date.now() + 60_000 })
            return new Response(null, { status: 201, headers: { "x-ms-lease-id": id } })
          }
          const held = active.get(name)
          const id = req.headers.get("x-ms-lease-id") ?? ""
          if (!held || held.id !== id || held.expiresAt <= Date.now()) {
            return new Response(null, { status: 412, headers: { "x-ms-error-code": "LeaseIdMismatchWithLeaseOperation" } })
          }
          if (action === "renew") {
            renewCount++
            const started = Date.now()
            const delay = renewCount <= 3 ? 5_000 : 100
            return new Promise<Response>(resolve => setTimeout(() => {
              held.expiresAt = started + 60_000
              resolve(new Response(null, { status: 200, headers: { "x-ms-lease-id": id } }))
            }, delay))
          }
          if (action === "release") {
            active.delete(name)
            return new Response(null, { status: 200 })
          }
        }
        if (req.method === "DELETE" && name.startsWith(expired)) {
          deleteCount++
          if (deleteCount === 1) {
            return new Promise<Response>(resolve => setTimeout(() => {
              vi.setSystemTime(Date.now() + 200)
              ctx.saved.delete(ctx.keyOf(name))
              resolve(new Response(null, { status: 202 }))
            }, 29_900))
          }
          if (deleteCount === 2) {
            return new Promise<Response>(resolve => setTimeout(() => {
              const nowMs = Date.now()
              for (const lease of active.values()) {
                if (lease.expiresAt <= nowMs) expiredSeenDuringDelete = true
              }
              ctx.saved.delete(ctx.keyOf(name))
              resolve(new Response(null, { status: 202 }))
            }, 65_000))
          }
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    const done = runJob(ctx.engine)
    await vi.advanceTimersByTimeAsync(150_000)
    await done

    expect(expiredSeenDuringDelete).toBe(false)
    expect(renewCount).toBeGreaterThanOrEqual(6)
    expect(ctx.has(`${expired}metadata.json`)).toBe(false)
  })

  it("renews leases in expiry order with bounded parallelism capped at 8", async () => {
    const expired = "backup-2026-08-01-020000/"
    const active = new Map<string, { id: string; expiresAt: number }>()
    const acquireOrder: string[] = []
    const renewStartOrder: string[] = []
    let inFlightRenews = 0
    let maxInFlightRenews = 0
    let deleteCount = 0

    const ctx = setupAzure({
      count: 10,
      override: (url, req) => {
        const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") {
            const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${active.size + 1}`
            const acquiredAt = Date.now()
            acquireOrder.push(name)
            return new Promise<Response>(resolve => setTimeout(() => {
              active.set(name, { id, expiresAt: acquiredAt + 60_000 })
              resolve(new Response(null, { status: 201, headers: { "x-ms-lease-id": id } }))
            }, 100))
          }
          const held = active.get(name)
          const id = req.headers.get("x-ms-lease-id") ?? ""
          if (!held || held.id !== id) return new Response(null, { status: 412 })
          if (action === "renew") {
            renewStartOrder.push(name)
            inFlightRenews++
            maxInFlightRenews = Math.max(maxInFlightRenews, inFlightRenews)
            const started = Date.now()
            return new Promise<Response>(resolve => setTimeout(() => {
              inFlightRenews--
              held.expiresAt = started + 60_000
              resolve(new Response(null, { status: 200, headers: { "x-ms-lease-id": id } }))
            }, 500))
          }
          if (action === "release") {
            active.delete(name)
            return new Response(null, { status: 200 })
          }
        }
        if (req.method === "DELETE" && name.startsWith(expired)) {
          deleteCount++
          if (deleteCount === 1) {
            return new Promise<Response>(resolve => setTimeout(() => {
              ctx.saved.delete(ctx.keyOf(name))
              resolve(new Response(null, { status: 202 }))
            }, 35_000))
          }
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    const done = runJob(ctx.engine)
    await vi.advanceTimersByTimeAsync(60_000)
    await done

    expect(acquireOrder.length).toBe(12)
    expect(maxInFlightRenews).toBe(8)
    expect(renewStartOrder.slice(0, acquireOrder.length)).toEqual(acquireOrder)
  })

  it("stops the candidate, keeps remaining files, and warns when renewal fails", async () => {
    const expired = "backup-2026-08-01-020000/"

    // (a) Renewal fails during slow acquisition -> stops before first DELETE, leaves no journal.
    {
      const active = new Map<string, string>()
      const deleted: string[] = []
      let acquireCount = 0
      const ctx = setupAzure({
        count: 1,
        override: (url, req) => {
          const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") {
              const idx = ++acquireCount
              const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${idx}`
              return new Promise<Response>(resolve => setTimeout(() => {
                active.set(name, id)
                resolve(new Response(null, { status: 201, headers: { "x-ms-lease-id": id } }))
              }, idx === 1 ? 0 : 35_000))
            }
            if (action === "renew") {
              return new Response(null, { status: 412, headers: { "x-ms-error-code": "LeaseIdMismatchWithLeaseOperation" } })
            }
            if (action === "release") {
              active.delete(name)
              return new Response(null, { status: 200 })
            }
          }
          if (req.method === "DELETE" && name.startsWith(expired)) deleted.push(name)
          return undefined
        },
      })
      ctx.seedExpired(expired)
      const done = runJob(ctx.engine)
      await vi.advanceTimersByTimeAsync(90_000)
      const job = await done
      expect(deleted).toHaveLength(0)
      expect(ctx.has(`${expired}metadata.json`)).toBe(true)
      expect(job.log.join("\n")).toContain("replacement protection could not be renewed")
    }

    // (b) Renewal fails mid-delete -> stops before second DELETE, keeping remaining files.
    {
      const active = new Map<string, string>()
      const deleted: string[] = []
      let deleteCount = 0
      const ctx = setupAzure({
        count: 1,
        override: (url, req) => {
          const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") {
              const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${active.size + 1}`
              active.set(name, id)
              return new Response(null, { status: 201, headers: { "x-ms-lease-id": id } })
            }
            if (action === "renew") {
              return new Response(null, { status: 412, headers: { "x-ms-error-code": "LeaseIdMismatchWithLeaseOperation" } })
            }
            if (action === "release") {
              active.delete(name)
              return new Response(null, { status: 200 })
            }
          }
          if (req.method === "DELETE" && name.startsWith(expired)) {
            deleteCount++
            if (deleteCount === 1) {
              return new Promise<Response>(resolve => setTimeout(() => {
                deleted.push(name)
                ctx.saved.delete(ctx.keyOf(name))
                resolve(new Response(null, { status: 202 }))
              }, 35_000))
            }
            deleted.push(name)
          }
          return undefined
        },
      })
      ctx.seedExpired(expired)
      const done = runJob(ctx.engine)
      await vi.advanceTimersByTimeAsync(50_000)
      const job = await done
      expect(deleted).toHaveLength(1)
      expect(ctx.has(`${expired}metadata.json`)).toBe(true)
      expect(job.log.join("\n")).toContain("replacement protection could not be renewed")
    }
  })

  it("stops before DELETE when a lease is within the 10s safety margin and cannot be confirmed renewed", async () => {
    const expired = "backup-2026-08-01-020000/"
    const active = new Map<string, string>()
    let deleteDispatched = 0
    let acquireIndex = 0

    const ctx = setupAzure({
      count: 1,
      override: (url, req) => {
        const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") {
            const idx = ++acquireIndex
            const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${idx}`
            return new Promise<Response>(resolve => setTimeout(() => {
              active.set(name, id)
              resolve(new Response(null, { status: 201, headers: { "x-ms-lease-id": id } }))
            }, idx === 1 ? 52_000 : 0))
          }
          if (action === "renew") {
            return new Promise<Response>(resolve => setTimeout(() => {
              resolve(new Response(null, { status: 200, headers: { "x-ms-lease-id": req.headers.get("x-ms-lease-id") ?? "" } }))
            }, 52_000))
          }
          if (action === "release") {
            active.delete(name)
            return new Response(null, { status: 200 })
          }
        }
        if (req.method === "DELETE" && name.startsWith(expired)) {
          deleteDispatched++
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    const done = runJob(ctx.engine)
    await vi.advanceTimersByTimeAsync(180_000)
    const job = await done

    expect(deleteDispatched).toBe(0)
    expect(ctx.has(`${expired}metadata.json`)).toBe(true)
    expect(ctx.has(`${expired}DeviceConfigurations/Old.json`)).toBe(true)
    expect(job.log.join("\n")).toContain("replacement protection could not be renewed")
  })
})

describe("Item 2: bounded lease cleanup", () => {
  it("aborts in-flight renewals immediately on cleanup and enforces one 30s total deadline", async () => {
    const expired = "backup-2026-08-01-020000/"
    let renewAborted = false
    let cleanupStartedAt: number | undefined
    let cleanupFinishedAt: number | undefined
    let releaseCalls = 0
    let deleteCount = 0

    const ctx = setupAzure({
      count: 18,
      override: (url, req) => {
        const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") {
            const id = req.headers.get("x-ms-proposed-lease-id") || "lease"
            return new Response(null, { status: 201, headers: { "x-ms-lease-id": id } })
          }
          if (action === "renew") {
            return new Promise<Response>((_resolve, reject) => {
              req.signal.addEventListener("abort", () => {
                renewAborted = true
                cleanupStartedAt ??= Date.now()
                reject(req.signal.reason ?? new Error("aborted"))
              }, { once: true })
            })
          }
          if (action === "release") {
            releaseCalls++
            return new Promise<Response>(() => undefined)
          }
        }
        if (req.method === "DELETE" && name.startsWith(expired)) {
          deleteCount++
          if (deleteCount === 1) {
            return new Promise<Response>(resolve => setTimeout(() => {
              resolve(new Response(null, { status: 412 }))
            }, 31_000))
          }
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    let finished = false
    const job = ctx.engine.start({ tenantId: TENANT, clientId: "client", storageAccountName: "contoso", scope: DEVICE_CONFIG_SCOPE })
    const done = ctx.engine.waitForJob(job).then(() => {
      finished = true
      cleanupFinishedAt = Date.now()
    })
    await vi.advanceTimersByTimeAsync(65_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(finished).toBe(true)
    await done
    expect(job.status, job.log.join("\n")).toBe("Completed")

    expect(renewAborted).toBe(true)
    expect(releaseCalls).toBeGreaterThan(0)
    expect(cleanupStartedAt).toBeDefined()
    expect(cleanupFinishedAt).toBeDefined()
    expect(cleanupFinishedAt! - cleanupStartedAt!).toBeLessThanOrEqual(30_000)
  })

  it("releases leases in parallel capped at 8 and still attempts release for locally expired leases", async () => {
    const expired = "backup-2026-08-01-020000/"
    // Part A: 12 leases released in parallel capped at 8.
    {
      let inFlightReleases = 0
      let maxInFlightReleases = 0
      let releaseCount = 0
      const ctx = setupAzure({
        count: 10,
        override: (url, req) => {
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") {
              return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
            }
            if (action === "release") {
              releaseCount++
              inFlightReleases++
              maxInFlightReleases = Math.max(maxInFlightReleases, inFlightReleases)
              return new Promise<Response>(resolve => setTimeout(() => {
                inFlightReleases--
                resolve(new Response(null, { status: 200 }))
              }, 1_000))
            }
          }
          return undefined
        },
      })
      ctx.seedExpired(expired)
      const done = runJob(ctx.engine)
      await vi.advanceTimersByTimeAsync(5_000)
      await done
      expect(releaseCount).toBe(12)
      expect(maxInFlightReleases).toBe(8)
    }

    // Part B: Leases already past local expiry are still released (Azure may still hold them).
    {
      const releasedIds: string[] = []
      const acquiredIds: string[] = []
      const ctx = setupAzure({
        count: 1,
        override: (url, req) => {
          const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") {
              const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${acquiredIds.length + 1}`
              acquiredIds.push(id)
              return new Response(null, { status: 201, headers: { "x-ms-lease-id": id } })
            }
            if (action === "renew") {
              return new Response(null, { status: 412, headers: { "x-ms-error-code": "LeaseIdMismatchWithLeaseOperation" } })
            }
            if (action === "release") {
              releasedIds.push(req.headers.get("x-ms-lease-id") ?? "")
              return new Response(null, { status: 200 })
            }
          }
          if (req.method === "DELETE" && name.startsWith(expired)) {
            return new Promise<Response>(resolve => setTimeout(() => {
              resolve(new Response(null, { status: 412 }))
            }, 65_000))
          }
          return undefined
        },
      })
      ctx.seedExpired(expired)
      const done = runJob(ctx.engine)
      await vi.advanceTimersByTimeAsync(70_000)
      await done
      expect(acquiredIds.length).toBe(3)
      expect(releasedIds.sort()).toEqual([...acquiredIds].sort())
    }
  })
})

describe("Item 3: permanent lease or local lock unavailability warnings", () => {
  it("shows a clear Azure RBAC setup warning after 3 consecutive runs with the same 403 and resets once leases work", async () => {
    const progress = memoryStore()
    let leaseStatus: number | null = 403
    const ctx = setupAzure({
      count: 1,
      progress,
      override: (_url, req) => {
        if (req.method === "PUT" && new URL(req.url).searchParams.get("comp") === "lease" && req.headers.get("x-ms-lease-action") === "acquire") {
          if (leaseStatus === 403) {
            return new Response(null, { status: 403, headers: { "x-ms-error-code": "AuthorizationPermissionMismatch" } })
          }
          if (leaseStatus === 409) {
            return new Response(null, { status: 409, headers: { "x-ms-error-code": "LeaseAlreadyPresent" } })
          }
          return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
        }
        return undefined
      },
    })
    ctx.seedExpired("backup-2026-08-01-020000/")
    ctx.seedExpired("backup-2026-08-02-020000/")

    const run1 = await runJob(ctx.createEngine())
    expect(run1.log.join("\n")).not.toContain("Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write")

    await vi.advanceTimersByTimeAsync(1_000)
    const run2 = await runJob(ctx.createEngine())
    expect(run2.log.join("\n")).not.toContain("Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write")

    await vi.advanceTimersByTimeAsync(1_000)
    const run3 = await runJob(ctx.createEngine())
    const log3 = run3.log.join("\n")
    expect(log3).toContain("3 consecutive runs")
    expect(log3).toContain("Storage Blob Data Contributor")
    expect(log3).toContain("Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write")

    leaseStatus = null
    await vi.advanceTimersByTimeAsync(1_000)
    await runJob(ctx.createEngine())
    expect(ctx.has("backup-2026-08-01-020000/metadata.json")).toBe(false)
    expect(readRetentionProgress(progress.get(`${TENANT}/contoso/false`)).leaseFailures).toBeUndefined()
  })

  it("does not trigger the permanent 403 warning when runs alternate with a different error", async () => {
    const progress = memoryStore()
    let leaseStatus = 403
    const ctx = setupAzure({
      count: 1,
      progress,
      override: (_url, req) => {
        if (req.method === "PUT" && new URL(req.url).searchParams.get("comp") === "lease" && req.headers.get("x-ms-lease-action") === "acquire") {
          return new Response(null, {
            status: leaseStatus,
            headers: { "x-ms-error-code": leaseStatus === 403 ? "AuthorizationPermissionMismatch" : "LeaseAlreadyPresent" },
          })
        }
        return undefined
      },
    })
    ctx.seedExpired("backup-2026-08-01-020000/")

    await runJob(ctx.createEngine())
    expect(readRetentionProgress(progress.get(`${TENANT}/contoso/false`)).leaseFailures).toEqual({ key: "azure:403:AuthorizationPermissionMismatch", count: 1 })
    leaseStatus = 409
    await vi.advanceTimersByTimeAsync(1_000)
    await runJob(ctx.createEngine())
    expect(readRetentionProgress(progress.get(`${TENANT}/contoso/false`)).leaseFailures).toBeUndefined()
    leaseStatus = 403
    await vi.advanceTimersByTimeAsync(1_000)
    const run3 = await runJob(ctx.createEngine())
    expect(run3.log.join("\n")).not.toContain("Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write")
    expect(readRetentionProgress(progress.get(`${TENANT}/contoso/false`)).leaseFailures).toEqual({ key: "azure:403:AuthorizationPermissionMismatch", count: 1 })
  })

  it.each([
    ["an unsupported folder", true],
    ["a lock held by another instance", false],
  ])("warns about the local folder after 3 consecutive runs only for %s", async (_name, unsupported) => {
    const root = mkdtempSync(join(tmpdir(), "tv-local-lock-perm-")); tempRoots.push(root)
    const account = localStorageAccountName(TENANT)
    const store = new LocalBlobStore(root, [MASTER])
    const progress = memoryStore()
    await store.createContainer(account, BACKUP_CONTAINER)
    const oldPrefix = "backup-2026-08-01-020000/"
    await store.put(account, BACKUP_CONTAINER, `${oldPrefix}DeviceConfigurations/Old.json`, Buffer.from(JSON.stringify(OLD_ITEM)), "application/json")
    await store.put(account, BACKUP_CONTAINER, `${oldPrefix}${BACKUP_OWNER_FILE}`, Buffer.from(JSON.stringify(OWNER)), "application/json")
    await store.put(account, BACKUP_CONTAINER, `${oldPrefix}metadata.json`, Buffer.from(JSON.stringify(ONE_ITEM_MANIFEST)), "application/json")

    let failLock = true
    const originalAcquire = store.acquireRetentionLock.bind(store)
    vi.spyOn(store, "acquireRetentionLock").mockImplementation(async (...args) => {
      if (failLock) {
        throw unsupported
          ? new BlobLeaseUnsupportedError("The backup folder does not support the local retention lock (EOPNOTSUPP).")
          : new BlobLeaseConflictError("Another TenuVault instance is currently running retention on this backup folder.")
      }
      return originalAcquire(...args)
    })

    let clock = new Date(NOW.getTime())
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      const url = new URL(req.url)
      if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, req)
      return withServerDate(Response.json({ value: [] }), clock)
    }
    const runLocal = async () => {
      const engine = new BackupEngine({
        fetch: fetchImpl,
        getToken: async () => "token",
        retentionDays: () => 30,
        retentionProgress: progress,
        now: () => clock,
      })
      const job = engine.start({ tenantId: TENANT, clientId: "client", storageAccountName: account, scope: DEVICE_CONFIG_SCOPE })
      await engine.waitForJob(job)
      expect(job.status).toBe("Completed")
      clock = new Date(clock.getTime() + 2_000)
      return job
    }

    const run1 = await runLocal()
    expect(run1.log.join("\n")).not.toContain("3 consecutive runs")
    const run2 = await runLocal()
    expect(run2.log.join("\n")).not.toContain("3 consecutive runs")
    const run3 = await runLocal()
    const log3 = run3.log.join("\n")
    if (unsupported) {
      expect(log3).toContain("3 consecutive runs")
      expect(log3).toContain("does not support the local retention lock")
    } else {
      expect(log3).not.toContain("does not support the local retention lock")
    }

    failLock = false
    await runLocal()
    expect(await store.list(account, BACKUP_CONTAINER, oldPrefix)).toEqual([])
    expect(readRetentionProgress(progress.get(`${TENANT}/${account}/false`)).leaseFailures).toBeUndefined()
  })
})

describe("Item 4: owner-and-process local retention lock and container scoping", () => {
  it("never expires by time while holder lives, reclaims only same-host dead or reused PIDs, and skips foreign/unreadable locks with clear warnings", async () => {
    const root = mkdtempSync(join(tmpdir(), "tv-lock-owner-")); tempRoots.push(root)
    const account = localStorageAccountName(TENANT)
    const storeA = new LocalBlobStore(root, [MASTER])
    const storeB = new LocalBlobStore(root, [MASTER])
    await storeA.createContainer(account, BACKUP_CONTAINER)
    const lockPath = join(root, account, BACKUP_CONTAINER, ".tenuvault-retention.lock")

    // 1. Acquired lock holds { id, host, pid, processStart, app: "TenuVault" } and never expires by mtime.
    const liveId = await storeA.acquireRetentionLock(account, BACKUP_CONTAINER)
    const written = JSON.parse(readFileSync(lockPath, "utf8"))
    expect(written).toMatchObject({ id: liveId, host: hostname(), pid: process.pid, app: "TenuVault" })
    expect(written.processStart).toBeDefined()
    expect(written.expiresAt).toBeUndefined()
    expect(written.durationMs).toBeUndefined()
    const hoursAgo = (Date.now() - 10 * 3_600_000) / 1000
    utimesSync(lockPath, hoursAgo, hoursAgo)
    await expect(storeB.acquireRetentionLock(account, BACKUP_CONTAINER)).rejects.toBeInstanceOf(BlobLeaseConflictError)
    // Local container lease does not accept renew.
    const renewResp = await handleLocalBlobRequest(storeA, new Request(`https://${account}.blob.core.windows.net/${BACKUP_CONTAINER}?restype=container&comp=lease`, {
      method: "PUT",
      headers: { "x-ms-lease-action": "renew", "x-ms-lease-id": liveId },
    }))
    expect(renewResp.status).toBe(400)
    await storeA.releaseRetentionLock(account, BACKUP_CONTAINER, liveId)
    expect(existsSync(lockPath)).toBe(false)

    // 2. Same host + dead PID (real exited child process) -> reclaimed.
    const exited = spawnSync(process.execPath, ["-e", ""])
    expect(exited.pid).toBeGreaterThan(0)
    writeFileSync(lockPath, JSON.stringify({ id: "dead-pid", host: hostname(), pid: exited.pid!, processStart: "old-start", app: "TenuVault" }))
    const reclaimedDead = await storeB.acquireRetentionLock(account, BACKUP_CONTAINER)
    expect(JSON.parse(readFileSync(lockPath, "utf8")).id).toBe(reclaimedDead)
    await storeB.releaseRetentionLock(account, BACKUP_CONTAINER, reclaimedDead)

    // 3. Same host + alive PID with different processStart of the same kind (PID reuse) -> reclaimed.
    // Inject a process reader with complete, comparable tokens (including boot ID) so the test
    // does not depend on host /proc/sys/kernel/random/boot_id availability.
    const reuseReader: ProcessInfoReader = {
      isPidAlive: pid => pid === process.pid,
      readProcessStart: async pid => (pid === process.pid ? "proc:boot-id-1:2000" : "gone"),
    }
    const storeReuse = new LocalBlobStore(root, [MASTER], undefined, undefined, reuseReader)
    writeFileSync(lockPath, JSON.stringify({ id: "reused-pid", host: hostname(), pid: process.pid, processStart: "proc:boot-id-1:1000", app: "TenuVault" }))
    const reclaimedReuse = await storeReuse.acquireRetentionLock(account, BACKUP_CONTAINER)
    expect(JSON.parse(readFileSync(lockPath, "utf8")).id).toBe(reclaimedReuse)
    await storeReuse.releaseRetentionLock(account, BACKUP_CONTAINER, reclaimedReuse)

    // 4. Foreign host lock -> never reclaimed; clear warning names lockPath and instructs admin.
    writeFileSync(lockPath, JSON.stringify({ id: "remote-lock", host: "other-workstation.local", pid: exited.pid!, processStart: "old-start", app: "TenuVault" }))
    await expect(storeB.acquireRetentionLock(account, BACKUP_CONTAINER)).rejects.toThrow(lockPath)
    await expect(storeB.acquireRetentionLock(account, BACKUP_CONTAINER)).rejects.toThrow(/no other computer is running TenuVault/i)
    expect(JSON.parse(readFileSync(lockPath, "utf8")).id).toBe("remote-lock")

    // 5. Corrupt/unreadable lock -> never reclaimed; clear warning names lockPath and instructs admin.
    writeFileSync(lockPath, "{not-valid-json")
    await expect(storeB.acquireRetentionLock(account, BACKUP_CONTAINER)).rejects.toThrow(lockPath)
    await expect(storeB.acquireRetentionLock(account, BACKUP_CONTAINER)).rejects.toThrow(/no other computer is running TenuVault/i)
    expect(readFileSync(lockPath, "utf8")).toBe("{not-valid-json")

    // Backups and restores remain unaffected while foreign/corrupt lock is present.
    await storeA.put(account, BACKUP_CONTAINER, "backup-2026-10-12-120000/metadata.json", Buffer.from('{"ok":true}'), "application/json")
    const restored = await storeA.get(account, BACKUP_CONTAINER, "backup-2026-10-12-120000/metadata.json")
    expect(restored.data.toString()).toBe('{"ok":true}')
  })

  it("scopes retention locks per container directory rather than the whole root", async () => {
    const root = mkdtempSync(join(tmpdir(), "tv-lock-scope-")); tempRoots.push(root)
    const accountA = localStorageAccountName(TENANT)
    const accountB = localStorageAccountName(OTHER_TENANT)
    const storeA = new LocalBlobStore(root, [MASTER])
    const storeB = new LocalBlobStore(root, [MASTER])
    await storeA.createContainer(accountA, BACKUP_CONTAINER)
    await storeA.createContainer(accountA, LARGE_BACKUP_CONTAINER)
    await storeB.createContainer(accountB, BACKUP_CONTAINER)

    const lockA = await storeA.acquireRetentionLock(accountA, BACKUP_CONTAINER)
    expect(existsSync(join(root, ".tenuvault-retention.lock"))).toBe(false)
    expect(existsSync(join(root, accountA, BACKUP_CONTAINER, ".tenuvault-retention.lock"))).toBe(true)

    const lockB = await storeB.acquireRetentionLock(accountB, BACKUP_CONTAINER)
    const lockLarge = await storeB.acquireRetentionLock(accountA, LARGE_BACKUP_CONTAINER)
    await expect(storeB.acquireRetentionLock(accountA, BACKUP_CONTAINER)).rejects.toBeInstanceOf(BlobLeaseConflictError)

    await storeA.releaseRetentionLock(accountA, BACKUP_CONTAINER, lockA)
    await storeB.releaseRetentionLock(accountB, BACKUP_CONTAINER, lockB)
    await storeB.releaseRetentionLock(accountA, LARGE_BACKUP_CONTAINER, lockLarge)
  })
})

describe("Round 3 findings: version-tied replacement coverage and outer-loop stopCleanup exit", () => {
  it("4721002106: stops cleanup and keeps planned backups when journal resume observes a newer replacement version", async () => {
    const replacementP = "backup-2026-10-01-120000/"
    const candidateX = "backup-2026-08-02-120000/"
    const candidateY = "backup-2026-08-01-120000/"
    const complianceItem = { id: "comp-1" }
    const deviceItem = { id: "dev-1" }
    const manifestBoth = {
      TenantId: TENANT,
      Status: "Success",
      Failures: 0,
      Coverage: "Complete",
      Scope: { Included: ["DeviceConfigurations", "CompliancePolicies"] },
      Outcomes: [
        { Folder: "DeviceConfigurations", Outcome: "saved", Saved: 1 },
        { Folder: "CompliancePolicies", Outcome: "saved", Saved: 1 },
      ],
      Items: {
        "DeviceConfigurations/dev-1": { file: "Dev.json", hash: snapshotHash(deviceItem), sha256: sha256(deviceItem) },
        "CompliancePolicies/comp-1": { file: "Comp.json", hash: snapshotHash(complianceItem), sha256: sha256(complianceItem) },
      },
      ItemCounts: { DeviceConfigurations: 1, CompliancePolicies: 1, TotalPolicies: 2 },
    }
    const manifestCompOnly = {
      TenantId: TENANT,
      Status: "Success",
      Failures: 0,
      Coverage: "Complete",
      Scope: { Included: ["CompliancePolicies"] },
      Outcomes: [
        { Folder: "CompliancePolicies", Outcome: "saved", Saved: 1 },
      ],
      Items: {
        "CompliancePolicies/comp-1": { file: "Comp.json", hash: snapshotHash(complianceItem), sha256: sha256(complianceItem) },
      },
      ItemCounts: { CompliancePolicies: 1, TotalPolicies: 1 },
    }
    const manifestY = {
      TenantId: TENANT,
      Status: "Success",
      Failures: 0,
      Scope: { Included: ["CompliancePolicies"] },
      Items: {
        "CompliancePolicies/comp-1": { file: "Comp.json", hash: snapshotHash(complianceItem), sha256: sha256(complianceItem) },
      },
      ItemCounts: { CompliancePolicies: 1, TotalPolicies: 1 },
    }

    // (a) Replacement P changes to a valid CompliancePolicies-only version before Y's journal resume check:
    // neither X nor Y may be deleted.
    {
      const progress = memoryStore()
      let mutatedP = false
      const deletes: string[] = []
      const ctx = setupAzure({
        count: 0,
        progress,
        override: (url, req) => {
          const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
            return new Response(null, { status: 200 })
          }
          if (req.method === "GET" && url.searchParams.get("comp") === "list" && url.searchParams.get("prefix") === candidateY && !mutatedP) {
            mutatedP = true
            ctx.saved.delete(ctx.keyOf(`${replacementP}DeviceConfigurations/Dev.json`))
            ctx.seed(`${replacementP}metadata.json`, manifestCompOnly)
          }
          if (req.method === "DELETE") deletes.push(name)
          return undefined
        },
      })
      const reqNoTypes = {
        tenantId: TENANT,
        clientId: "client",
        storageAccountName: "contoso",
        scope: { excluded: INTUNE_TYPES.map(type => type.folder) },
      }
      ctx.seed(`${replacementP}DeviceConfigurations/Dev.json`, deviceItem)
      ctx.seed(`${replacementP}CompliancePolicies/Comp.json`, complianceItem)
      ctx.seed(`${replacementP}${BACKUP_OWNER_FILE}`, OWNER)
      ctx.seed(`${replacementP}metadata.json`, manifestBoth)
      ctx.seedExpired(candidateX)
      ctx.seed(`${candidateY}CompliancePolicies/Comp.json`, complianceItem)
      ctx.seed(`${candidateY}${BACKUP_OWNER_FILE}`, OWNER)
      ctx.seed(`${candidateY}metadata.json`, manifestY)
      const compEtag = ctx.etag(`${candidateY}CompliancePolicies/Comp.json`)
      const ownerEtag = ctx.etag(`${candidateY}${BACKUP_OWNER_FILE}`)
      const metaEtag = ctx.etag(`${candidateY}metadata.json`)
      progress.set(`${TENANT}/contoso/false`, JSON.stringify({
        reviews: {},
        deletions: {
          [candidateY]: {
            prefixes: [candidateY],
            remnant: false,
            folders: ["CompliancePolicies"],
            untagged: false,
            remaining: {
              [`${candidateY}CompliancePolicies/Absent.json`]: '"missing-etag"',
              [`${candidateY}CompliancePolicies/Comp.json`]: compEtag,
              [`${candidateY}metadata.json`]: metaEtag,
              [`${candidateY}${BACKUP_OWNER_FILE}`]: ownerEtag,
            },
            deleted: [],
          },
        },
      }))

      const job = ctx.engine.start(reqNoTypes)
      await ctx.engine.waitForJob(job)
      await vi.advanceTimersByTimeAsync(0)
      expect(job.status, job.log.join("\n")).toBe("Completed")
      expect(mutatedP).toBe(true)
      expect(deletes).toEqual([])
      expect(ctx.has(`${candidateX}metadata.json`)).toBe(true)
      expect(ctx.has(`${candidateY}metadata.json`)).toBe(true)
      expect(job.log.join("\n")).toContain("changed during retention")
    }

    // (b) When replacement P is unchanged, both X and Y proceed and are deleted.
    {
      const freshProgress = memoryStore()
      const ctx = setupAzure({
        count: 0,
        progress: freshProgress,
        override: (url, req) => {
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
            return new Response(null, { status: 200 })
          }
          return undefined
        },
      })
      const reqNoTypes = {
        tenantId: TENANT,
        clientId: "client",
        storageAccountName: "contoso",
        scope: { excluded: INTUNE_TYPES.map(type => type.folder) },
      }
      ctx.seed(`${replacementP}DeviceConfigurations/Dev.json`, deviceItem)
      ctx.seed(`${replacementP}CompliancePolicies/Comp.json`, complianceItem)
      ctx.seed(`${replacementP}${BACKUP_OWNER_FILE}`, OWNER)
      ctx.seed(`${replacementP}metadata.json`, manifestBoth)
      ctx.seedExpired(candidateX)
      ctx.seed(`${candidateY}CompliancePolicies/Comp.json`, complianceItem)
      ctx.seed(`${candidateY}${BACKUP_OWNER_FILE}`, OWNER)
      ctx.seed(`${candidateY}metadata.json`, manifestY)
      const compEtag = ctx.etag(`${candidateY}CompliancePolicies/Comp.json`)
      const ownerEtag = ctx.etag(`${candidateY}${BACKUP_OWNER_FILE}`)
      const metaEtag = ctx.etag(`${candidateY}metadata.json`)
      freshProgress.set(`${TENANT}/contoso/false`, JSON.stringify({
        reviews: {},
        deletions: {
          [candidateY]: {
            prefixes: [candidateY],
            remnant: false,
            folders: ["CompliancePolicies"],
            untagged: false,
            remaining: {
              [`${candidateY}CompliancePolicies/Absent.json`]: '"missing-etag"',
              [`${candidateY}CompliancePolicies/Comp.json`]: compEtag,
              [`${candidateY}metadata.json`]: metaEtag,
              [`${candidateY}${BACKUP_OWNER_FILE}`]: ownerEtag,
            },
            deleted: [],
          },
        },
      }))

      const job = ctx.engine.start(reqNoTypes)
      await ctx.engine.waitForJob(job)
      await vi.advanceTimersByTimeAsync(0)
      expect(job.status, job.log.join("\n")).toBe("Completed")
      expect(ctx.has(`${candidateX}metadata.json`)).toBe(false)
      expect(ctx.has(`${candidateY}metadata.json`)).toBe(false)
    }
  })

  it("4721002120: exits the outer plan loop on stopCleanup, while keeping continue for candidate-local lease refusal", async () => {
    const candidate1 = "backup-2026-08-02-120000/"
    const candidate2 = "backup-2026-08-01-120000/"

    // (a) Renewal fails during candidate 1 -> stopCleanup exits outer loop so
    // candidate 2 issues NO DELETEs even though candidate 2's leases would succeed.
    {
      const deletes: string[] = []
      const released: string[] = []
      let acquireCount = 0
      let renewFailedOnce = false
      const ctx = setupAzure({
        count: 1,
        override: (url, req) => {
          const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") {
              const idx = ++acquireCount
              // Delay second acquire of candidate 1 past 30s so renewal triggers and fails during candidate 1 only.
              const delay = idx === 2 ? 35_000 : 0
              const id = req.headers.get("x-ms-proposed-lease-id") || `lease-${idx}`
              return new Promise<Response>(resolve => setTimeout(() => {
                resolve(new Response(null, { status: 201, headers: { "x-ms-lease-id": id } }))
              }, delay))
            }
            if (action === "renew") {
              if (!renewFailedOnce) {
                renewFailedOnce = true
                return new Response(null, { status: 412, headers: { "x-ms-error-code": "LeaseIdMismatchWithLeaseOperation" } })
              }
              return new Response(null, { status: 200 })
            }
            if (action === "release") {
              released.push(name)
              return new Response(null, { status: 200 })
            }
          }
          if (req.method === "DELETE") deletes.push(name)
          return undefined
        },
      })
      ctx.seedExpired(candidate1)
      ctx.seedExpired(candidate2)

      const done = runJob(ctx.engine)
      await vi.advanceTimersByTimeAsync(90_000)
      const job = await done
      expect(renewFailedOnce).toBe(true)
      expect(deletes).toEqual([])
      expect(released.length).toBeGreaterThan(0)
      expect(ctx.has(`${candidate1}metadata.json`)).toBe(true)
      expect(ctx.has(`${candidate2}metadata.json`)).toBe(true)
      expect(job.log.join("\n")).toContain("replacement protection could not be renewed")
    }

    // (b) Candidate-local lease acquisition refusal (409 on candidate 1 only) still allows candidate 2 to proceed.
    {
      const deletes: string[] = []
      let refusedOnce = false
      const ctx = setupAzure({
        count: 1,
        override: (url, req) => {
          const name = decodeURIComponent(url.pathname.slice(`/${BACKUP_CONTAINER}/`.length))
          if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
            const action = req.headers.get("x-ms-lease-action")
            if (action === "acquire") {
              if (!refusedOnce) {
                refusedOnce = true
                return new Response(null, { status: 409, headers: { "x-ms-error-code": "LeaseAlreadyPresent" } })
              }
              return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
            }
            return new Response(null, { status: 200 })
          }
          if (req.method === "DELETE") deletes.push(name)
          return undefined
        },
      })
      ctx.seedExpired(candidate1)
      ctx.seedExpired(candidate2)

      const job = await runJob(ctx.engine)
      expect(refusedOnce).toBe(true)
      expect(ctx.has(`${candidate1}metadata.json`)).toBe(true)
      expect(ctx.has(`${candidate2}metadata.json`)).toBe(false)
      expect(deletes.some(name => name.startsWith(candidate2))).toBe(true)
      expect(job.log.join("\n")).toContain("could not be leased before deletion")
    }
  })
})

describe("Round 10 findings: checkpointed fresh verification for deletion journals", () => {
  it("4723063805: checkpoints fresh verification across consecutive 110 KB budgeted runs for two 70 KB payloads and keeps remaining files until complete", async () => {
    const progress = memoryStore()
    const expired = "backup-2026-08-01-020000/"
    const padding = "x".repeat(70_000)

    const ctx = setupAzure({
      count: 2,
      payloadPadding: padding,
      progress,
      limits: { candidates: 32, requests: 200, bytes: 110_000 },
      override: (url, req) => {
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
          return new Response(null, { status: 200 })
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    const progressKey = `${TENANT}/contoso/false`
    progress.set(progressKey, JSON.stringify({
      reviews: {},
      deletions: {
        [expired]: {
          prefixes: [expired],
          remnant: false,
          folders: ["DeviceConfigurations"],
          untagged: false,
          remaining: {
            [`${expired}DeviceConfigurations/Absent.json`]: '"absent-etag"',
            [`${expired}DeviceConfigurations/Old.json`]: ctx.etag(`${expired}DeviceConfigurations/Old.json`),
            [`${expired}metadata.json`]: ctx.etag(`${expired}metadata.json`),
            [`${expired}${BACKUP_OWNER_FILE}`]: ctx.etag(`${expired}${BACKUP_OWNER_FILE}`),
          },
          deleted: [],
        },
      },
    }))

    let sawPartialFreshCheckpoint = false
    for (let run = 0; run < 8; run++) {
      if (run > 0) vi.setSystemTime(new Date(NOW.getTime() + run * 60_000))
      await runJob(ctx.createEngine())
      const state = readRetentionProgress(progress.get(progressKey))
      const journal = state.deletions?.[expired]
      if (journal?.fresh) {
        const entries = Object.values(journal.fresh)
        if (entries.some(entry => !entry.done && Object.keys(entry.files).length === 1)) {
          sawPartialFreshCheckpoint = true
          expect(ctx.has(`${expired}DeviceConfigurations/Old.json`)).toBe(true)
          expect(ctx.has(`${expired}metadata.json`)).toBe(true)
          expect(ctx.has(`${expired}${BACKUP_OWNER_FILE}`)).toBe(true)
        }
      }
      if (!ctx.has(`${expired}metadata.json`)) break
    }

    expect(sawPartialFreshCheckpoint).toBe(true)
    expect(ctx.has(`${expired}DeviceConfigurations/Old.json`)).toBe(false)
    expect(ctx.has(`${expired}metadata.json`)).toBe(false)
    expect(ctx.has(`${expired}${BACKUP_OWNER_FILE}`)).toBe(false)
    expect(readRetentionProgress(progress.get(progressKey)).deletions).toBeUndefined()
  })

  it("4723063805: resets persisted fresh verification progress when keyring fingerprint changes", async () => {
    const progress = memoryStore()
    const expired = "backup-2026-08-01-020000/"
    const padding = "y".repeat(70_000)

    const ctx = setupAzure({
      count: 2,
      payloadPadding: padding,
      progress,
      limits: { candidates: 32, requests: 200, bytes: 110_000 },
      override: (url, req) => {
        if (req.method === "PUT" && url.searchParams.get("comp") === "lease") {
          const action = req.headers.get("x-ms-lease-action")
          if (action === "acquire") return new Response(null, { status: 201, headers: { "x-ms-lease-id": req.headers.get("x-ms-proposed-lease-id") || "lease" } })
          return new Response(null, { status: 200 })
        }
        return undefined
      },
    })

    ctx.seedExpired(expired)
    const progressKey = `${TENANT}/contoso/false`
    progress.set(progressKey, JSON.stringify({
      reviews: {},
      deletions: {
        [expired]: {
          prefixes: [expired],
          remnant: false,
          folders: ["DeviceConfigurations"],
          untagged: false,
          remaining: {
            [`${expired}DeviceConfigurations/Absent.json`]: '"absent-etag"',
            [`${expired}DeviceConfigurations/Old.json`]: ctx.etag(`${expired}DeviceConfigurations/Old.json`),
            [`${expired}metadata.json`]: ctx.etag(`${expired}metadata.json`),
            [`${expired}${BACKUP_OWNER_FILE}`]: ctx.etag(`${expired}${BACKUP_OWNER_FILE}`),
          },
          deleted: [],
        },
      },
    }))

    let anchorPrefix = ""
    let bindingBefore = ""
    let firstPayload = ""
    let step = 0
    for (; step < 8; step++) {
      if (step > 0) vi.setSystemTime(new Date(NOW.getTime() + step * 60_000))
      await runJob(ctx.createEngine())
      const freshMap = readRetentionProgress(progress.get(progressKey)).deletions?.[expired]?.fresh
      if (freshMap) {
        const hit = Object.entries(freshMap).find(([, entry]) => !entry.done && Object.keys(entry.files).length === 1)
        if (hit) {
          anchorPrefix = hit[0]
          bindingBefore = hit[1].binding
          firstPayload = Object.keys(hit[1].files)[0]!
          break
        }
      }
    }
    expect(bindingBefore).not.toBe("")
    expect(ctx.has(`${expired}metadata.json`)).toBe(true)

    // Rotate keyring fingerprint: fresh verification resets and re-reads firstPayload instead of completing from stale progress.
    ctx.keys.unshift(Buffer.alloc(32, 9))
    let sawResetCheckpoint = false
    for (let extra = 1; extra <= 8; extra++) {
      const callsBefore = ctx.calls.length
      vi.setSystemTime(new Date(NOW.getTime() + (step + extra) * 60_000))
      await runJob(ctx.createEngine())
      const freshAfterKey = readRetentionProgress(progress.get(progressKey)).deletions?.[expired]?.fresh?.[anchorPrefix]
      if (freshAfterKey && freshAfterKey.binding !== bindingBefore && !freshAfterKey.done) {
        sawResetCheckpoint = true
        const reReadFirst = ctx.calls.slice(callsBefore).filter(c => c.request.method === "GET" && c.name === `${anchorPrefix}${firstPayload}`)
        expect(reReadFirst.length).toBeGreaterThanOrEqual(1)
        expect(ctx.has(`${expired}metadata.json`)).toBe(true)
        break
      }
    }
    expect(sawResetCheckpoint).toBe(true)
    expect(ctx.has(`${expired}metadata.json`)).toBe(true)

    for (let extra = 9; extra <= 16; extra++) {
      vi.setSystemTime(new Date(NOW.getTime() + (step + extra) * 60_000))
      await runJob(ctx.createEngine())
      if (!ctx.has(`${expired}metadata.json`)) break
    }
    expect(ctx.has(`${expired}metadata.json`)).toBe(false)
  })
})
