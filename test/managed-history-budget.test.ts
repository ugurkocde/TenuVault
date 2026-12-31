import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { AccessGate } from "../src/main/managed-backup/gate"
import { historyBroker } from "../src/main/managed-backup/broker"
import { sharedHistory } from "../src/main/managed-backup/history"
import { ApiHost } from "../src/main/api/host"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { effectiveRights } from "../src/shared/managed-access"
import type { ManagedStatus } from "../src/shared/managed-backup"
import { BACKUP_CONTAINER, DELEGATED_CLIENT_SECRET, INTERNAL_API_ORIGIN, localStorageAccountName } from "../src/shared/constants"
import * as list from "../src/portal/app/api/list-backups/route"
import * as changes from "../src/portal/app/api/backup-changes/route"
import * as drift from "../src/portal/app/api/detect-drifts/route"

afterEach(() => vi.unstubAllGlobals())

it("bounds encrypted inventory scans and service exchanges for local and Azure history", async () => {
  const tenantId = randomUUID(), local = localStorageAccountName(tenantId)
  const root = await mkdtemp(join(tmpdir(), "history-budget-"))
  try {
    const store = new LocalBlobStore(root, [Buffer.alloc(32, 1)])
    await store.createContainer(local, BACKUP_CONTAINER)
    const files = new Map<string, Buffer>()
    const backups: string[] = []
    const payload = Buffer.from(JSON.stringify({ id: "one", displayName: "Example" }))
    const sha256 = createHash("sha256").update(payload).digest("hex")
    const size = process.env.TV_HISTORY_BENCH ? 1000 : 100
    const items = Object.fromEntries(Array.from({ length: size }, (_, i) =>
      ["DeviceConfigurations/" + i, { file: i + ".json", hash: "a".repeat(22), sha256 }]))
    const save = async (name: string, value: Buffer) => {
      files.set(name, value)
      await store.put(local, BACKUP_CONTAINER, name, value, "application/json")
    }
    const scans = vi.spyOn(store, "list")
    const pages = vi.spyOn(store, "historyPage")
    const damage = vi.spyOn(store, "damage")
    for (const count of [5, 10]) {
      while (backups.length < count) {
        const name = "backup-2026-01-01-" + new Date(backups.length * 1000).toISOString().slice(11, 19).replaceAll(":", "")
        backups.push(name)
        for (let i = 0; i < size; i += 16) await Promise.all(Object.values(items).slice(i, i + 16)
          .map(row => save(name + "/DeviceConfigurations/" + row.file, payload)))
        await save(name + "/metadata.json", Buffer.from(JSON.stringify({ TenantId: tenantId, BackupFolder: name, Status: "Success",
          Scope: { Included: ["DeviceConfigurations"], Excluded: [] }, Items: items })))
      }
      for (const account of [local, "budgetazure"]) for (const shared of [false, true]) {
        let requests = 0, exchanges = 0
        const storage: typeof fetch = async (input, init) => {
          requests++
          const url = new URL(input instanceof Request ? input.url : input)
          if (account === local) return handleLocalBlobRequest(store, new Request(input, init))
          if (url.pathname === "/" + BACKUP_CONTAINER) {
            const prefix = url.searchParams.get("prefix") ?? ""
            const start = Number(url.searchParams.get("marker")), limit = Number(url.searchParams.get("maxresults")) || 5000
            const folders = url.searchParams.has("delimiter")
            const names = (folders ? backups.map(id => id + "/") : [...files.keys()]).filter(id => id.startsWith(prefix))
            const rows = names.slice(start, start + limit).map(id => folders ? `<BlobPrefix><Name>${id}</Name></BlobPrefix>` :
              `<Blob><Name>${id}</Name><Properties><Etag>v1</Etag><Content-Length>${files.get(id)!.length}</Content-Length></Properties></Blob>`)
            return new Response(`<EnumerationResults><Blobs>${rows.join("")}</Blobs><NextMarker>${names.length > start + limit ? start + limit : ""}</NextMarker></EnumerationResults>`)
          }
          const data = files.get(url.pathname.slice(BACKUP_CONTAINER.length + 2))
          return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 })
        }
        const rights = effectiveRights([{ sid: tenantId, role: "viewer", workloads: ["intune"] }], [tenantId])
        const gate = new AccessGate({ enabled: true, mode: async () => shared ? "roles" : "none",
          read: async () => ({ mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0.0", account, rights } as ManagedStatus),
          tenants: () => [tenantId], selection: () => ({ services: ["intune"] }), jobTenant: () => undefined })
        const broker = historyBroker(tenantId, account, storage, async () => "")
        const history = sharedHistory(gate, () => query => { exchanges++; return broker(query, rights, tenantId) })
        const host = new ApiHost({ routes: { "/api/list-backups": list, "/api/backup-changes": changes, "/api/detect-drifts": drift },
          guard: (req, meta) => gate.guard(req, meta.trigger, meta), bindAccess: (req, body, meta) => gate.bindAccess(new URL(req.url).pathname, JSON.parse(body), meta) })
        vi.stubGlobal("fetch", createBridgedFetch({ history, dispatch: req => host.dispatch(req), fetch: storage,
          handleLocalBlob: shared ? async () => new Response(null, { status: 404 }) : storage,
          getDelegatedToken: async () => ({ accessToken: "fixture", expiresOn: null }) }))
        for (const kind of ["history", "dashboard", "mcp", "compare", "drift"]) {
          const route = kind === "compare" ? "backup-changes" : kind === "drift" ? "detect-drifts" : "list-backups"
          const body = { tenantId, appId: tenantId, clientSecret: DELEGATED_CLIENT_SECRET, storageAccountName: account,
            resourceGroupName: "local", subscriptionId: "local", summary: kind !== "history",
            backupId: backups.at(-1), baseline: backups.at(-2), comparison: backups.at(-1) }
          pages.mockClear()
          scans.mockClear()
          damage.mockClear()
          exchanges = requests = 0
          const start = performance.now()
          const response = await host.dispatch(new Request(INTERNAL_API_ORIGIN + "/api/" + route, {
            method: "POST", body: JSON.stringify(body) }), kind === "mcp" ? { trigger: "mcp" } : {})
          const result = await response.json()
          console.log(count, account === local ? "local" : "azure", shared, kind, Math.round(performance.now() - start), requests, exchanges, scans.mock.calls.length + damage.mock.calls.length + pages.mock.calls.length)
          if (shared) {
            expect(exchanges).toBeLessThanOrEqual(count + 5)
            expect(requests).toBeLessThanOrEqual(2 * count + 5)
            expect(pages.mock.calls.length).toBe(account === local ? 1 : 0)
            expect(scans.mock.calls.length + damage.mock.calls.length).toBe(0)
          }
          expect(response.status, JSON.stringify(result.error)).toBe(200)
          if (route === "list-backups") {
            expect(result.backups).toHaveLength(count)
            expect(result.backups[0].totalPolicies).toBe(size)
          } else expect(result.changes ?? result.drifts).toEqual([])
        }
      }
    }
  } finally { await rm(root, { force: true, recursive: true }) }
}, 300_000)
