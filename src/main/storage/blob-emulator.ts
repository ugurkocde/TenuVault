import { randomUUID } from "node:crypto"
import { authenticatedBackupRead } from "./authenticated-read"
import { LARGE_BACKUP_CONTAINER } from "../../shared/backup-storage"
import { AsyncLocalStorage } from "node:async_hooks"
import { BACKUP_CONTAINER, LOCAL_STORAGE_PREFIX, localStorageAccountName } from "../../shared/constants"
import { DAMAGE_KINDS_HEADER } from "../../shared/damaged-files"
import { BlobAlreadyExistsError, BlobConditionNotMetError, BlobDeleteInterruptedError, BlobLeaseConflictError, BlobLeaseUnsupportedError, BlobProtectedError, BlobQuarantinedError, BlobReplacementChangedError, BlobNotFoundError, damageKinds, IncompleteInventoryError, MAX_NAMED_FILES, type ExpectedReplacement, type InventoryDamage, type LocalBlobStore, type StoredBlob } from "./local-blob-store"

/**
 * Serves the subset of the Azure Blob REST API that the shared API routes use
 * (list containers, create/get container, list/get/put/delete blobs) from the
 * encrypted local store, for tenants whose backups stay on this device.
 *
 * Local accounts are named `tvlocal-<tenant id>`. The hyphen makes them invalid as
 * real Azure storage account names, so they can never collide with one.
 */

const HOST = /^(tvlocal-[a-z0-9-]+)\.blob\.core\.windows\.net$/i
const blobLeases = new WeakMap<LocalBlobStore, Map<string, { id: string; expiresAt: number }>>()

function storeBlobLeases(store: LocalBlobStore): Map<string, { id: string; expiresAt: number }> {
  let leases = blobLeases.get(store)
  if (!leases) {
    leases = new Map()
    blobLeases.set(store, leases)
  }
  return leases
}

export function localAccountFromUrl(url: URL): string | null {
  const match = HOST.exec(url.hostname)
  return match?.[1] ? match[1].toLowerCase() : null
}

/**
 * The tenant and storage account of the API route being handled (null for a route without
 * one). Work a route starts (such as a backup) keeps them. Outside any route (scheduled
 * backups) there is none.
 */
const routeContext = new AsyncLocalStorage<{ tenant: string | null; storageAccount: string | null }>()

const text = (value: unknown) => (typeof value === "string" && value ? value : null)

/** Routes running now that name storage on this device, such as a restore reading a local backup. */
let localRoutes = 0

/** Whether a route that names storage on this device is still running. */
export function localRoutesRunning(): boolean {
  return localRoutes > 0
}

/** Runs a route handler so local storage only serves the tenant named in its request. */
export function withRouteTenant<T>(tenantId: unknown, run: () => T, storageAccountName?: unknown): T {
  const storageAccount = text(storageAccountName)?.toLowerCase() ?? null
  return routeContext.run({ tenant: text(tenantId), storageAccount }, () => isLocalAccount(storageAccount ?? undefined) ? counted(run) : run())
}

export function currentRouteAccount() { return routeContext.getStore()?.storageAccount ?? null }

export function currentRouteTenant(): string | null {
  return routeContext.getStore()?.tenant ?? null
}

function counted<T>(run: () => T): T {
  localRoutes++
  let result: T
  try {
    result = run()
  } catch (error) {
    localRoutes--
    throw error
  }
  if (!(result instanceof Promise)) {
    localRoutes--
    return result
  }
  return result.finally(() => { localRoutes-- }) as T
}

/**
 * Whether the route being handled keeps the backups of `tenantId` on this device. Such a
 * route needs no Azure Storage token: local blob requests are served without one.
 */
export function routeUsesLocalStorage(tenantId: string): boolean {
  return routeContext.getStore()?.storageAccount === localStorageAccountName(tenantId)
}

export function isLocalAccount(storageAccountName: string | undefined): boolean {
  return Boolean(storageAccountName?.toLowerCase().startsWith(LOCAL_STORAGE_PREFIX))
}

const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function error(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`,
    { status, headers: { "content-type": "application/xml", "x-ms-error-code": code, ...extraHeaders } },
  )
}

const etag = (blob: StoredBlob) => blob.etag ?? `"0x${blob.lastModified.getTime().toString(16).toUpperCase()}"`

function blobXml(blob: StoredBlob, includeMetadata = false): string {
  return (
    `<Blob><Name>${xml(blob.name)}</Name><Properties>` +
    `<Creation-Time>${blob.created.toUTCString()}</Creation-Time>` +
    `<Last-Modified>${blob.lastModified.toUTCString()}</Last-Modified>` +
    `<Etag>${etag(blob)}</Etag>` +
    `<Content-Length>${blob.size}</Content-Length>` +
    `<Content-Type>${xml(blob.contentType)}</Content-Type>` +
    `<BlobType>BlockBlob</BlobType><LeaseStatus>unlocked</LeaseStatus><LeaseState>available</LeaseState>` +
    `</Properties>` +
    (includeMetadata && blob.metadata ? `<Metadata>${Object.entries(blob.metadata).filter(([key]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)).map(([key, value]) => `<${key}>${xml(value)}</${key}>`).join("")}</Metadata>` : "") +
    `</Blob>`
  )
}

// Internal service calls only. A request header cannot select the reduced
// listing or bypass the ordinary inventory checks used for retention.
export const brokerMarker = new AsyncLocalStorage<boolean>()
export const brokerListing = new AsyncLocalStorage<boolean>()

async function listBlobs(store: LocalBlobStore, account: string, container: string, query: URLSearchParams) {
  const prefix = query.get("prefix") ?? ""
  const delimiter = query.get("delimiter") ?? ""
  const marker = query.get("marker") ?? ""
  const maxResults = Math.min(Number(query.get("maxresults")) || 5000, 5000)

  if (brokerListing.getStore()) {
    const page = await store.historyPage(account, container, prefix, delimiter, marker)
    const rows = page.rows.map(row => row.prefix ? `<BlobPrefix><Name>${xml(row.name)}</Name></BlobPrefix>` :
      `<Blob><Name>${xml(row.name)}</Name><Properties><Last-Modified>${row.modified}</Last-Modified></Properties></Blob>`)
    return new Response(`<EnumerationResults><Blobs>${rows.join("")}</Blobs><NextMarker>${xml(page.next)}</NextMarker></EnumerationResults>`,
      { headers: { "x-tenuvault-unreadable-files": String(page.unreadable) } })
  }

  // Blobs and virtual folders in one lexicographic stream, like Azure.
  const items: Array<{ key: string; xml: string }> = []
  const prefixes = new Set<string>()
  for (const blob of await store.list(account, container, prefix)) {
    if (!blob.name.startsWith(prefix)) continue
    const rest = blob.name.slice(prefix.length)
    const cut = delimiter ? rest.indexOf(delimiter) : -1
    if (cut >= 0) {
      const folder = prefix + rest.slice(0, cut + delimiter.length)
      if (!prefixes.has(folder)) {
        prefixes.add(folder)
        items.push({ key: folder, xml: `<BlobPrefix><Name>${xml(folder)}</Name></BlobPrefix>` })
      }
    } else {
      items.push({ key: blob.name, xml: blobXml(blob, query.get("include")?.split(",").includes("metadata")) })
    }
  }
  items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const start = marker ? items.findIndex((item) => item.key >= marker) : 0
  const page = start < 0 ? [] : items.slice(start, start + maxResults)
  const next = start >= 0 ? items[start + maxResults] : undefined

  return new Response(
    `<?xml version="1.0" encoding="utf-8"?>` +
      `<EnumerationResults ServiceEndpoint="https://${account}.blob.core.windows.net/" ContainerName="${xml(container)}">` +
      (prefix ? `<Prefix>${xml(prefix)}</Prefix>` : "<Prefix />") +
      (marker ? `<Marker>${xml(marker)}</Marker>` : "") +
      `<MaxResults>${maxResults}</MaxResults>` +
      (delimiter ? `<Delimiter>${xml(delimiter)}</Delimiter>` : "") +
      `<Blobs>${page.map((item) => item.xml).join("")}</Blobs>` +
      (next ? `<NextMarker>${xml(next.key)}</NextMarker>` : "<NextMarker />") +
      `</EnumerationResults>`,
    { status: 200, headers: { "content-type": "application/xml" } },
  )
}

export async function handleLocalBlobRequest(store: LocalBlobStore, request: Request): Promise<Response> {
  const url = new URL(request.url)
  const account = localAccountFromUrl(url)
  if (!account) return error(400, "InvalidUri", "Not a local TenuVault storage account.")
  const context = routeContext.getStore()
  if (context !== undefined && (context.tenant === null || localStorageAccountName(context.tenant) !== account)) {
    return error(403, "AuthorizationFailure", "This request may only use the local backups of its own tenant.")
  }

  const method = request.method.toUpperCase()
  const query = url.searchParams
  const [containerSegment, ...blobSegments] = url.pathname.replace(/^\//, "").split("/")
  const container = decodeURIComponent(containerSegment ?? "")
  const blobName = blobSegments.map(decodeURIComponent).join("/")

  try {
    // Account level: list containers.
    if (!container) {
      if (method === "GET" && query.get("comp") === "list") {
        const names = await store.listContainers(account)
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://${account}.blob.core.windows.net/">` +
            `<Containers>${names.map((n) => `<Container><Name>${xml(n)}</Name><Properties /></Container>`).join("")}</Containers>` +
            `<NextMarker /></EnumerationResults>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        )
      }
      return error(400, "UnsupportedHttpVerb", `${method} is not supported on the account.`)
    }

    // Container level.
    if (!blobName && query.get("restype") === "container") {
      if (method === "PUT" && query.get("comp") === "lease") {
        if (!(await store.containerExists(account, container))) {
          return error(404, "ContainerNotFound", "The specified container does not exist.")
        }
        const action = (request.headers.get("x-ms-lease-action") ?? "").toLowerCase()
        if (action === "acquire") {
          let protectedPrefixes: string[] | undefined
          const rawPrefixes = request.headers.get("x-tenuvault-protected-prefixes")
          if (rawPrefixes) {
            try {
              const parsed = JSON.parse(rawPrefixes) as unknown
              if (Array.isArray(parsed) && parsed.every(entry => typeof entry === "string" && entry.length > 0)) {
                protectedPrefixes = parsed
              }
            } catch {
              return error(400, "InvalidHeaderValue", "Invalid protected prefixes header.")
            }
          }
          const leaseId = await store.acquireRetentionLock(account, container, request.headers.get("x-ms-proposed-lease-id") ?? undefined, protectedPrefixes, request.signal)
          if (request.signal?.aborted) {
            await store.releaseRetentionLock(account, container, leaseId).catch(() => undefined)
            throw request.signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
          }
          return new Response(null, { status: 201, headers: { "x-ms-lease-id": leaseId } })
        }
        const leaseId = request.headers.get("x-ms-lease-id") ?? ""
        if (!leaseId) return error(400, "MissingRequiredHeader", "x-ms-lease-id is required.")
        if (action === "release") {
          const { warning } = await store.releaseRetentionLock(account, container, leaseId)
          return new Response(null, { status: 200, headers: warning ? { "x-tenuvault-lock-warning": encodeURIComponent(warning) } : undefined })
        }
        return error(400, "InvalidHeaderValue", `Unsupported lease action: ${action}`)
      }
      if (method === "PUT") {
        return (await store.createContainer(account, container))
          ? new Response(null, { status: 201 })
          : error(409, "ContainerAlreadyExists", "The specified container already exists.")
      }
      if (!(await store.containerExists(account, container))) {
        return error(404, "ContainerNotFound", "The specified container does not exist.")
      }
      if (method === "GET" && query.get("comp") === "list") return await listBlobs(store, account, container, query)
      if (method === "GET" || method === "HEAD") {
        // Container properties say how much of the backup folder could not be read, so a list of
        // backups can say that some may be missing from it.
        const inspect = [BACKUP_CONTAINER, LARGE_BACKUP_CONTAINER].includes(container) || container === "audit-logs" && store.reportsAuditGaps
        const damage: InventoryDamage = inspect ? await store.damage(account, container) : { files: [], unavailable: new Map(), unattributed: 0 }
        return new Response(null, {
          status: 200,
          headers: {
            "x-tenuvault-unreadable-files": String(damage.files.length),
            "x-tenuvault-unavailable-backups": String(damage.unavailable.size),
            // The encrypted file names on disk (hex), so the files can be found to restore or remove them.
            "x-tenuvault-unreadable-file-names": damage.files.slice(0, MAX_NAMED_FILES).map((file) => file.file).join(","),
            // The same files by why they cannot be used, so the list can say what to do about them.
            [DAMAGE_KINDS_HEADER]: JSON.stringify(damageKinds(damage)),
          },
        })
      }
      return error(400, "UnsupportedHttpVerb", `${method} is not supported on containers.`)
    }

    if (!blobName) return error(400, "InvalidUri", "A blob name is required.")

    // Blob level.
    const leaseKey = `${account}\0${container}\0${blobName}`
    const leases = storeBlobLeases(store)
    const activeLease = () => {
      const held = leases.get(leaseKey)
      if (!held) return undefined
      if (held.expiresAt <= Date.now()) {
        leases.delete(leaseKey)
        return undefined
      }
      return held
    }
    if (method === "PUT" && query.get("comp") === "lease") {
      await store.get(account, container, blobName)
      const action = (request.headers.get("x-ms-lease-action") ?? "").toLowerCase()
      const durationSec = Number(request.headers.get("x-ms-lease-duration") ?? "60")
      const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? durationSec * 1000 : 60_000
      const held = activeLease()
      if (action === "acquire") {
        if (held) return error(409, "LeaseAlreadyPresent", "There is already a lease present.")
        const leaseId = request.headers.get("x-ms-proposed-lease-id") || randomUUID()
        leases.set(leaseKey, { id: leaseId, expiresAt: Date.now() + durationMs })
        return new Response(null, { status: 201, headers: { "x-ms-lease-id": leaseId } })
      }
      const leaseId = request.headers.get("x-ms-lease-id") ?? ""
      if (!leaseId) return error(400, "MissingRequiredHeader", "x-ms-lease-id is required.")
      if (!held || held.id !== leaseId) return error(412, "LeaseIdMismatchWithLeaseOperation", "The lease ID specified did not match the lease ID for the blob.")
      if (action === "renew") {
        held.expiresAt = Date.now() + durationMs
        return new Response(null, { status: 200, headers: { "x-ms-lease-id": leaseId } })
      }
      if (action === "release") {
        leases.delete(leaseKey)
        return new Response(null, { status: 200 })
      }
      return error(400, "InvalidHeaderValue", `Unsupported lease action: ${action}`)
    }
    if (method === "PUT") {
      const held = activeLease()
      if (held && request.headers.get("x-ms-lease-id") !== held.id) {
        return error(412, "LeaseIdMissing", "There is currently a lease on the blob and no lease ID was specified in the request.")
      }
      const data = new Uint8Array(await request.arrayBuffer())
      const metadata = Object.fromEntries([...request.headers].filter(([key]) => key.startsWith("x-ms-meta-")).map(([key, value]) => [key.slice("x-ms-meta-".length), value]))
      const blob = await store.put(account, container, blobName, data, request.headers.get("content-type") ?? "application/octet-stream", request.headers.get("if-none-match") === "*", Object.keys(metadata).length ? metadata : undefined, request.headers.get("if-match") ?? undefined)
      return new Response(null, { status: 201, headers: { etag: etag(blob), "last-modified": blob.lastModified.toUTCString() } })
    }
    if (method === "GET" || method === "HEAD") {
      const { blob, data } = brokerMarker.getStore() ? await store.historyMarker(account, container, blobName) : await store.get(account, container, blobName)
      const headers = {
        "content-type": blob.contentType,
        "content-length": String(blob.size),
        "last-modified": blob.lastModified.toUTCString(),
        etag: etag(blob),
        "x-ms-blob-type": "BlockBlob",
        // Stored metadata comes back the way Azure returns it, with the x-ms-meta- prefix.
        ...Object.fromEntries(Object.entries(blob.metadata ?? {}).map(([key, value]) => [`x-ms-meta-${key}`, value])),
      }
      return authenticatedBackupRead(new Response(method === "HEAD" ? null : new Uint8Array(data), { status: 200, headers }))
    }
    if (method === "DELETE") {
      const held = activeLease()
      if (held && request.headers.get("x-ms-lease-id") !== held.id) {
        return error(412, "LeaseIdMissing", "There is currently a lease on the blob and no lease ID was specified in the request.", { "x-tenuvault-delete-unchanged": "1" })
      }
      let expectedReplacements: ExpectedReplacement[] | undefined
      if (request.headers.get("x-tenuvault-expected-replacements") === "1") {
        try {
          const parsed = JSON.parse(await request.text()) as unknown
          if (Array.isArray(parsed) && parsed.every(entry =>
            entry && typeof entry === "object" && !Array.isArray(entry)
            && typeof (entry as { prefix?: unknown }).prefix === "string"
            && (entry as { prefix: string }).prefix.length > 0
            && (entry as { blobs?: unknown }).blobs && typeof (entry as { blobs: unknown }).blobs === "object"
            && !Array.isArray((entry as { blobs: unknown }).blobs)
            && Object.values((entry as { blobs: Record<string, unknown> }).blobs).every(tag => typeof tag === "string" && tag.length > 0))) {
            expectedReplacements = parsed as ExpectedReplacement[]
          } else {
            return error(400, "InvalidHeaderValue", "Invalid expected replacements payload.", { "x-tenuvault-delete-unchanged": "1" })
          }
        } catch {
          return error(400, "InvalidHeaderValue", "Invalid expected replacements payload.", { "x-tenuvault-delete-unchanged": "1" })
        }
      }
      await store.delete(account, container, blobName, {
        ifMatch: request.headers.get("if-match") ?? undefined,
        retentionLockId: request.headers.get("x-tenuvault-retention-lock-id") ?? undefined,
        expectedReplacements,
      })
      leases.delete(leaseKey)
      return new Response(null, { status: 202 })
    }
    return error(400, "UnsupportedHttpVerb", `${method} is not supported on blobs.`)
  } catch (caught) {
    const unchanged = method === "DELETE" && !(caught instanceof BlobQuarantinedError) && !(caught instanceof BlobDeleteInterruptedError)
      ? { "x-tenuvault-delete-unchanged": "1" }
      : undefined
    if (caught instanceof BlobProtectedError) return error(409, "BackupProtectedByRetention", caught.message, unchanged)
    if (caught instanceof BlobReplacementChangedError) {
      const headers: Record<string, string> = { ...unchanged }
      if (caught.restoredEtag) headers["x-tenuvault-restored-etag"] = caught.restoredEtag
      return error(409, "ReplacementChanged", caught.message, Object.keys(headers).length ? headers : undefined)
    }
    if (caught instanceof BlobLeaseConflictError) {
      if (method === "DELETE") return error(412, "RetentionLockLost", caught.message, unchanged)
      const headers: Record<string, string> = {}
      if (caught.lockPath) headers["x-tenuvault-lock-path"] = encodeURIComponent(caught.lockPath)
      if (caught.holderId) headers["x-tenuvault-lock-holder"] = encodeURIComponent(caught.holderId)
      return error(409, caught.code ?? "LeaseAlreadyPresent", caught.message, Object.keys(headers).length ? headers : undefined)
    }
    if (caught instanceof BlobLeaseUnsupportedError) {
      const headers: Record<string, string> = { ...unchanged }
      if (caught.lockPath) headers["x-tenuvault-lock-path"] = encodeURIComponent(caught.lockPath)
      return error(409, caught.code ?? "LeaseUnavailable", caught.message, Object.keys(headers).length ? headers : undefined)
    }
    if (caught instanceof BlobAlreadyExistsError) return error(412, "ConditionNotMet", "The blob already exists.", unchanged)
    if (caught instanceof BlobQuarantinedError) return error(412, "BlobQuarantined", caught.message)
    if (caught instanceof BlobConditionNotMetError) return error(412, "ConditionNotMet", "The condition specified using HTTP conditional header(s) is not met.", unchanged)
    // Damaged files: retrying cannot help, so this is not a 5xx that clients retry. BackupUnavailable
    // is about one backup; InventoryIncomplete covers the rest, such as a blob that may be in a file
    // that could not be traced, or a delete refused while damage is present.
    if (caught instanceof IncompleteInventoryError) {
      const headers: Record<string, string> = { ...unchanged, "x-tenuvault-unreadable-files": String(caught.unreadableFiles) }
      if (caught.backup && caught.recoveryConflict) headers["x-tenuvault-recovery-conflict"] = "1"
      return error(409, caught.backup ? "BackupUnavailable" : "InventoryIncomplete", caught.message, headers)
    }
    if (caught instanceof BlobNotFoundError) {
      return (await store.containerExists(account, container))
        ? error(404, "BlobNotFound", "The specified blob does not exist.", unchanged)
        : error(404, "ContainerNotFound", "The specified container does not exist.", unchanged)
    }
    console.error("[backups] Local storage request failed:", caught)
    return error(500, "InternalError", caught instanceof Error ? caught.message : String(caught), unchanged)
  }
}
