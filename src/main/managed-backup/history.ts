import { serviceResponse } from "../../shared/history-response"
import { createHash } from "node:crypto"
import { decodeXml } from "~/lib/storage/list"
import { manifestView, readable } from "./broker"
import { can, WORKLOADS, ACCESS_ERRORS, HistoryTransportError, HistoryVerificationError, type HistoryFile, type HistoryPage, type HistoryRequest } from "../../shared/managed-access"
import { BACKUP_CONTAINER, BACKUP_OWNER_FILE, MAX_BACKUP_ARCHIVE_BYTES, localStorageAccountName } from "../../shared/constants"
import { backupContainer, logicalBackupName, LARGE_BACKUP_CONTAINER } from "../../shared/backup-storage"
import { currentRouteAccount, currentRouteTenant } from "../storage/blob-emulator"
import { executionMetadata } from "../api/execution-metadata"
import type { AccessGate } from "./gate"

// Only a service response authenticated by the helper may attest that a file
// was verified before redaction. An HTTP header from storage is not proof.
const projected = new WeakSet<Response>()
export const projectedRead = (response: Response) => projected.has(response)

type Send = (query: HistoryRequest, signal?: AbortSignal) => Promise<HistoryPage>
type Waiting = { signal: AbortSignal; name: string; resolve: (file: HistoryFile) => void; reject: (error: unknown) => void }
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const missing = () => new Response(null, { status: 404 })
const invalid = () => new HistoryVerificationError(ACCESS_ERRORS.unverified)
const unavailable = () => new Response("<Error><Code>BackupUnavailable</Code></Error>", {
  status: 409, headers: { "x-ms-error-code": "BackupUnavailable", "x-tenuvault-shared": "true" },
})

function deadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15 * 60_000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function abortable<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export class HistoryReader {
  private queues = new Map<string, Waiting[]>()
  constructor(private send: Send) {}

  private active = 0
  private waiting: (() => void)[] = []

  private async exchange(query: HistoryRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.active >= 2) await new Promise<void>(resolve => this.waiting.push(resolve))
    else this.active++
    const initial = query
    const cancel = (id: string) => {
      void this.send({ ...initial, continuation: id, cancel: true }).catch(() => undefined)
    }
    try {
      for (;;) {
        signal.throwIfAborted()
        const pending = this.send(query, signal).catch(error => {
          signal.throwIfAborted()
          throw new HistoryTransportError(error instanceof Error ? error.message : ACCESS_ERRORS.unavailable, { cause: error })
        })
        // The helper may still return the first operation ID after desktop cancellation.
        if (!query.continuation) void pending.then(page => {
          if (signal.aborted && "continuation" in page) cancel(page.continuation)
        }, () => undefined)
        const page = await abortable(pending, signal)
        if ("retry" in page) {
          if (page.retry === "expired") {
            if (initial.operation === "list" && initial.marker && !query.continuation) return page
            query = initial
          }
          await abortable(new Promise(resolve => setTimeout(resolve, 350)), signal)
          continue
        }
        if ("cancelled" in page) throw invalid()
        if (!("continuation" in page)) return page
        if (!page.continuation) throw invalid()
        query = { ...query, continuation: page.continuation }
        await abortable(new Promise(resolve => setTimeout(resolve, 150)), signal)
      }
    } finally {
      if (signal.aborted && query.continuation) cancel(query.continuation)
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }

  private first(container: string, name: string, signal: AbortSignal) {
    return new Promise<HistoryFile>((resolve, reject) => {
      const restoreOnly = !!executionMetadata.getStore()?.restoreWorkloads
      const key = JSON.stringify([container, restoreOnly])
      let queue = this.queues.get(key)
      if (!queue) {
        queue = []
        this.queues.set(key, queue)
        setImmediate(() => void this.flush(container, key, restoreOnly))
      }
      queue.push({ name, signal, resolve, reject })
    })
  }

  private async flush(container: string, key: string, restoreOnly: boolean) {
    const queue = this.queues.get(key)!
    this.queues.delete(key)
    while (queue.length) {
      if (queue[0]!.signal.aborted) {
        const entry = queue.shift()!
        entry.reject(entry.signal.reason)
        continue
      }
      const group = queue.slice(0, 16)
      const names = group.map(entry => entry.name)
      const controller = new AbortController()
      const cancel = () => { if (group.every(entry => entry.signal.aborted)) controller.abort() }
      for (const entry of group) entry.signal.addEventListener("abort", cancel, { once: true })
      try {
        const page = await this.exchange({ operation: "batch", container, names, ...(restoreOnly && { restoreOnly: true }) }, controller.signal)
        if (!("files" in page) || !page.files.length || page.files.length > names.length) throw invalid()
        for (const file of page.files) {
          const entry = queue.shift()!
          entry.resolve(file)
        }
      } catch (error) {
        for (const entry of queue.splice(0, names.length)) entry.reject(error)
      } finally { for (const entry of group) entry.signal.removeEventListener("abort", cancel) }
    }
  }

  async read(container: string, name: string, original: boolean, abort?: AbortSignal) {
    const signal = deadline(abort)
    signal.throwIfAborted()
    const first = await abortable(this.first(container, name, signal), signal)
    if ("missing" in first) return missing()
    if ("unverified" in first) {
      if (!name.endsWith("/metadata.json") && !name.endsWith("/" + BACKUP_OWNER_FILE)) throw invalid()
      return unavailable()
    }
    const { size, digest, redacted } = first
    if (original && redacted) throw invalid()
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BACKUP_ARCHIVE_BYTES) throw invalid()
    const parts = [Buffer.from(first.data, "base64")]
    let offset = parts[0]!.length
    while (offset < size) {
      const part = await abortable(this.exchange({ operation: "get", container, name, offset, digest, ...(executionMetadata.getStore()?.restoreWorkloads && { restoreOnly: true }) }, signal), signal)
      if (!("data" in part) || !part.data || part.digest !== digest || part.redacted !== redacted || part.size !== size) throw invalid()
      const bytes = Buffer.from(part.data, "base64")
      if (!bytes.length) throw invalid()
      parts.push(bytes)
      offset += bytes.length
    }
    const bytes = Buffer.concat(parts)
    if (offset !== size || createHash("sha256").update(bytes).digest("hex") !== digest) throw invalid()
    const response = new Response(new Uint8Array(bytes), { headers: { "content-type": "application/json",
      "content-length": String(size), "x-tenuvault-redacted": String(redacted), etag: '"' + digest + '"' } })
    if (redacted) projected.add(response)
    return response
  }

  async list(container: string, query: URLSearchParams, marker?: string, abort?: AbortSignal) {
    const signal = deadline(abort)
    const delimiter = query.get("delimiter")
    if (delimiter && delimiter !== "/") throw invalid()
    const page = await abortable(this.exchange({ operation: "list", container, marker, prefix: query.get("prefix") ?? "", delimiter: delimiter ? "/" : undefined }, signal), signal)
    if ("retry" in page) {
      const folders = executionMetadata.getStore()?.sharedFolders
      if (folders) for (const id of folders) if (backupContainer(id) === container) folders.delete(id)
      return serviceResponse(new Response(null, { status: 410 }))
    }
    if ("missing" in page) return missing()
    if ("unverified" in page) return unavailable()
    if (!("entries" in page)) throw invalid()
    const folders = executionMetadata.getStore()?.sharedFolders
    if (folders) for (const row of page.entries) folders.add(logicalBackupName(row.name).split("/")[0]!)
    const entries = page.entries.map(row => row.prefix ? `<BlobPrefix><Name>${xml(row.name)}</Name></BlobPrefix>` :
      `<Blob><Name>${xml(row.name)}</Name><Properties><Last-Modified>${xml(row.modified ?? "")}</Last-Modified><Content-Length>${row.size ?? 0}</Content-Length></Properties></Blob>`).join("")
    const next = page.marker ? "service:" + page.marker : ""
    const gap = page.unreadable ? `<SharedUnreadable>${page.unreadable}</SharedUnreadable>` : ""
    const inventory = page.inventoryGaps ? `<SharedInventoryGaps>${page.inventoryGaps}</SharedInventoryGaps>` : ""
    const unresolved = page.unresolved ? `<SharedUnresolved>${page.unresolved}</SharedUnresolved>` : ""
    return serviceResponse(new Response(`<EnumerationResults>${unresolved}${gap}${inventory}<Blobs>${entries}</Blobs><NextMarker>${xml(next)}</NextMarker></EnumerationResults>`,
      { headers: { "content-type": "application/xml", "x-tenuvault-shared": "true" } }))
  }
}

// Only route/documentation reads enter the overlay. Engine, lease and retention
// traffic uses the independent direct transport, including during an IPC backup.
export function sharedHistory(gate: AccessGate, session: (tenant: string) => Send) {
  const readers = new Map<string, HistoryReader>()
  async function matches(tenant: string, account: string) {
    return currentRouteTenant()?.toLowerCase() === tenant.toLowerCase() &&
      currentRouteAccount() === account && (await gate.status(tenant))?.account === account
  }
  return {
    matches,
    async read(request: Request, local?: (request: Request) => Promise<Response>) {
      const tenant = currentRouteTenant()
      if (!tenant || !["GET", "HEAD"].includes(request.method)) return
      const url = new URL(request.url)
      const [container, ...parts] = url.pathname.slice(1).split("/")
      if (!container || ![BACKUP_CONTAINER, LARGE_BACKUP_CONTAINER, "audit-logs"].includes(container)) return
      if (container === BACKUP_CONTAINER && parts[0] === "metadata") return
      const account = url.hostname.split(".")[0]!
      if (url.origin !== "https://" + account + ".blob.core.windows.net" || !await matches(tenant, account)) return
      const own = account === localStorageAccountName(tenant) ? local : undefined
      let reader = readers.get(tenant)
      if (!reader) {
        reader = new HistoryReader(session(tenant))
        readers.set(tenant, reader)
      }
      const rights = own && (await gate.status(tenant))?.rights
      const filter = rights && container !== "audit-logs" && !can(rights, "history.read", WORKLOADS)
      const relative = (name: string) => logicalBackupName(name).split("/").slice(1).join("/")
      const query = url.searchParams
      if (!parts.length && query.get("comp") === "list") {
        const marker = query.get("marker") ?? ""
        if (own && !marker.startsWith("service:")) {
          const response = await own(request)
          if (response.status !== 404) {
            if (!response.ok) return response
            let text = await response.text()
            if (filter) text = text.replace(/<(BlobPrefix|Blob)>([\s\S]*?)<\/\1>/g, (row, _tag, contents) => {
              const name = decodeXml(/<Name>([^<]+)<\/Name>/.exec(contents)?.[1] ?? "")
              return name && readable(rights, relative(name)) ? row : ""
            })
            return new Response(text.replace(/<NextMarker\s*\/>|<NextMarker><\/NextMarker>/, "<NextMarker>service:</NextMarker>"),
              { headers: { "content-type": "application/xml" } })
          }
        }
        // The personal half keeps its ordinary flat summary. Only the service
        // half uses scoped folder discovery, including for Dashboard and MCP.
        if (executionMetadata.getStore()?.sharedFolders && container !== "audit-logs") {
          if (query.get("prefix")?.includes("/")) return new Response("<EnumerationResults><Blobs/><NextMarker /></EnumerationResults>")
          query.set("delimiter", "/")
        }
        const result = await reader.list(container, query, marker.slice("service:".length) || undefined, request.signal)
        return own && result.status === 404 ? new Response("<EnumerationResults><Blobs/><NextMarker /></EnumerationResults>") : result
      }
      if (!parts.length) return own?.(request) ?? missing()
      if (parts.some(segment => /%2f|%5c/i.test(segment))) throw invalid()
      if (own) {
        const path = relative(parts.map(decodeURIComponent).join("/"))
        if (filter && !readable(rights, path)) throw invalid()
        const personal = await own(request)
        if (filter && personal.ok && request.method === "GET" && ["metadata.json", "run-status.json"].includes(path)) {
          // A personal file has no service signature. Preserve its original fingerprints
          // so the normal local integrity checks still run.
          const bytes = manifestView(await personal.json(), { ...rights, "raw.export": [...WORKLOADS] }, Buffer.alloc(0))
          return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/json" } })
        }
        if (personal.status !== 404) return personal
        // A missing item in a personal backup must not be filled from a different
        // service run that happened to start in the same second.
        if (container !== "audit-logs" && parts.length > 1 && parts[1] !== "metadata.json") {
          const manifest = new URL("/" + container + "/" + parts[0] + "/metadata.json", url)
          const localManifest = await own(new Request(manifest, { method: "HEAD", headers: request.headers }))
          if (localManifest.status !== 404) return localManifest.ok ? personal : localManifest
        }
      }
      const result = await reader.read(container, parts.map(decodeURIComponent).join("/"), !!executionMetadata.getStore()?.requiresOriginal, request.signal)
      return serviceResponse(request.method === "HEAD" ? new Response(null, result) : result)
    },
  }
}
