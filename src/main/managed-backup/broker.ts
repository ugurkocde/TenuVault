import { historyOperations, transferCache } from "./history-operations"
import { comparableSnapshot } from "../../shared/intune/compare"
import { indexPath, largeIndexes, LARGE_MAX_ITEMS, LARGE_SHARD_ITEMS, readIndexShard, relationPath, safeLargeId } from "../../shared/large-backup"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { projectEntry, projectItem } from "~/lib/audit/projection"
import { decodeXml } from "~/lib/storage/list"
import { BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_CONTAINER, BACKUP_RUN_RECORD_FILE, MAX_BACKUP_ARCHIVE_BYTES } from "../../shared/constants"
import { backupBlobName, backupContainer, LARGE_BACKUP_CONTAINER, logicalBackupName } from "../../shared/backup-storage"
import { isBackupName } from "../../shared/intune/backup-names"
import { AUDIT_ARCHIVE_FILE } from "../../shared/intune/audit-archive"
import { blobPath } from "../../shared/security"
import { can, WORKLOADS, workloadsForFolder, type HistoryPage, type HistoryRequest, type Rights } from "../../shared/managed-access"
import { fingerprint, indexEntry, projectSnapshot } from "./projection"
import { LEGACY_FOLDERS } from "../../shared/intune/scope"
import { ServiceError } from "./access"

const audit = "audit-logs"
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const deny = (): never => { throw new ServiceError("denied") }
const invalid = (): never => { throw new ServiceError("unverified") }
const safe = (path: string) => typeof path === "string" && path.length <= 1024 && !/[\\%?#:]/.test(path) &&
  path.split("/").every(part => !!part && part !== "." && part !== ".." && !/[. ]$/.test(part) && ![...part].some(c => c.charCodeAt(0) < 32))
const json = (bytes: Buffer) => JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes))
const encode = (value: unknown) => Buffer.from(JSON.stringify(value))

function itemFolder(path: string) {
  const [first, second] = path.split("/")
  return first === "_index" || first === "_relations" ? second ?? "" : first!
}

// Large snapshots point at a sorted index. Verify each shard used by the search against the root manifest.
async function largeFile(record: Record<string, unknown>, path: string, read: (path: string) => Promise<Buffer | null>,
  verified: Map<string, string[]>) {
  const type = itemFolder(path)
  const index = largeIndexes(record)[type]
  const hashes = record.LargeIndexHashes as Record<string, string> | undefined
  if (!index?.complete || !hashes || !/^[a-zA-Z0-9]+$/.test(type)) return invalid()
  async function shard(at: number) {
    if (at >= index!.shards) return invalid()
    const name = indexPath(type, at), bytes = await read(name)
    if (!bytes || sha(bytes) !== hashes![name]) return invalid()
    const rows = readIndexShard(json(bytes), Math.min(LARGE_SHARD_ITEMS, index!.count - at * LARGE_SHARD_ITEMS))
    return { rows, bytes }
  }
  const page = /^_index\/[a-zA-Z0-9]+\/(\d{6})\.json$/.exec(path)
  if (page) return (await shard(Number(page[1]))).bytes
  const relation = /^_relations\/[a-zA-Z0-9]+\/([\w-]+)\/([\w-]+)\/(\d{6})\.json$/.exec(path)
  const id = relation?.[1] ?? /^[a-zA-Z0-9]+\/([\w-]+)\.json$/.exec(path)?.[1]
  if (!safeLargeId(id)) return invalid()
  let low = 0, high = index.shards - 1
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const { rows } = await shard(mid)
    if (id.toLowerCase() < rows[0]!.id.toLowerCase()) high = mid - 1
    else if (id.toLowerCase() > rows.at(-1)!.id.toLowerCase()) low = mid + 1
    else {
      const entry = rows.find(row => row.id === id)
      if (!entry?.sha256) return invalid()
      const bytes = await read(type + "/" + entry.file)
      if (!bytes || sha(bytes) !== entry.sha256 || json(bytes).id !== id) return invalid()
      if (!relation) return bytes
      // Relationship shards have a single aggregate digest in the verified parent.
      const property = relation[2]!, target = Number(relation[3])
      const ref = json(bytes)[property]
      if (!safeLargeId(property) || ref?.complete !== true || !["sorted-id-shards-v1", "sorted-object-shards-v1"].includes(ref.format) ||
        !Number.isSafeInteger(ref.count) || ref.count < 1 || ref.count > LARGE_MAX_ITEMS ||
        ref.shards !== Math.ceil(ref.count / LARGE_SHARD_ITEMS) || target >= ref.shards) return invalid()
      // The parent pins the aggregate. Once verified, pin individual shard
      // digests too so a sequential reader need not rescan the entire relation.
      const key = JSON.stringify([entry.sha256, type, id, property])
      const known = verified.get(key)
      if (known) {
        const chunk = await read(path)
        if (!chunk || sha(chunk) !== known[target]) return invalid()
        return chunk
      }
      const digests: string[] = []
      const hash = createHash("sha256")
      let selected: Buffer | undefined
      for (let part = 0; part < ref.shards; part++) {
        const chunk = await read(relationPath(type, id, property, part))
        if (!chunk) return invalid()
        digests.push(sha(chunk))
        const values = json(chunk)
        if (!Array.isArray(values) || values.length !== Math.min(LARGE_SHARD_ITEMS, ref.count - part * LARGE_SHARD_ITEMS)) return invalid()
        for (const value of values) hash.update(JSON.stringify(ref.format === "sorted-id-shards-v1" ? value : comparableSnapshot(value)) + "\n")
        if (part === target) selected = chunk
      }
      if (!selected || hash.digest("hex") !== ref.hash) return invalid()
      if (verified.size >= 64) verified.delete(verified.keys().next().value!)
      verified.set(key, digests)
      return selected
    }
  }
  return invalid()
}

export function readable(rights: Rights, path: string) {
  if (!path || path === "metadata.json" || path === BACKUP_RUN_RECORD_FILE) return can(rights, "history.list")
  if (path === AUDIT_ARCHIVE_FILE || path === "AuditEvents/") return can(rights, "audit.read")
  return can(rights, "history.read", workloadsForFolder(itemFolder(path)))
}

function raw(rights: Rights, folder: string) {
  return workloadsForFolder(folder).every(id => can(rights, "raw.export", [id]) || can(rights, "restore", [id]))
}

export function manifestView(record: Record<string, unknown>, rights: Rights, secret: Buffer) {
  const view: Record<string, unknown> = {}
  for (const key of ["BackupDate", "BackupFolder", "StartTime", "EndTime", "CompletedAt", "Duration", "DurationSeconds", "Status",
    "RunbookVersion", "BackupFormat", "FormatVersion", "Source", "TenantId", "Trigger", "RunId", "RetryOf", "Failures", "AuthMode",
    "Coverage", "CompanionBackup", "RunStatus"]) {
    if (typeof record[key] === "string" || typeof record[key] === "number") view[key] = record[key]
  }
  const visible = (folder: unknown) => typeof folder === "string" && can(rights, "history.read", workloadsForFolder(folder))
  for (const key of ["Items", "LargeItems", "ItemCounts", "LargeSizes", "LargeIndexHashes"]) {
    if (!record[key]) continue
    const entries: [string, unknown][] = []
    for (const [name, value] of Object.entries(record[key]!)) {
      const folder = key === "LargeIndexHashes" ? itemFolder(name) : name.split("/")[0]!
      if (!visible(folder)) continue
      if (raw(rights, folder)) entries.push([name, value])
      else if (key === "Items") entries.push([name, indexEntry(value, secret)])
      else if (key === "LargeIndexHashes") entries.push([name, fingerprint(secret, value)])
      else if (key === "ItemCounts" && typeof value === "number") entries.push([name, value])
      else if (key === "LargeItems") {
        const { version, count, shards, complete } = value
        entries.push([name, { version, count, shards, complete }])
      }
    }
    view[key] = Object.fromEntries(entries)
  }
  for (const key of ["Outcomes", "LargeBackupOutcomes", "MaskedSecretItems"]) {
    if (Array.isArray(record[key])) view[key] = record[key].filter(row => visible(row?.Folder)).map(row => {
      if (raw(rights, row.Folder)) return row
      const { Folder, Outcome, Cause, Count, Id } = row
      return { Folder, Outcome, Cause, Count, Id }
    })
  }
  for (const key of ["SkippedTypes", "FailedTypes", "AppOnlyExcludedTypes"]) {
    if (Array.isArray(record[key])) view[key] = record[key].filter(visible)
  }
  const folders = new Set(["Items", "LargeItems"].flatMap(key => Object.keys(view[key] ?? {}).map(id => id.split("/")[0]!)))
  const hidden = [...folders].filter(folder => workloadsForFolder(folder).some(id =>
    !can(rights, "raw.export", [id]) && !can(rights, "restore", [id])))
  if (hidden.length) view.RedactedFolders = hidden
  if (record.Import) view.Import = true
  const scope = record.Scope as { Included?: string[]; Excluded?: string[] } | undefined
  if (scope || !can(rights, "history.read", WORKLOADS)) view.Scope = {
    Included: (scope?.Included ?? LEGACY_FOLDERS).filter(visible), Excluded: scope?.Excluded?.filter(visible),
  }
  if (record.AssignedGroups && can(rights, "history.read", WORKLOADS)) {
    const { file, count, sha256 } = record.AssignedGroups as Record<string, string>
    view.AssignedGroups = { file, count, sha256: raw(rights, BACKUP_ASSIGNED_GROUPS_FILE) ? sha256 : fingerprint(secret, sha256!) }
  }
  if (record.AuditArchive && can(rights, "audit.read")) {
    const { from, to, count, sha256, searchIncomplete } = record.AuditArchive as Record<string, string>
    view.AuditArchive = { from, to, count, searchIncomplete, sha256: raw(rights, "AuditEvents") ? sha256 : fingerprint(secret, sha256!) }
  }
  if (record.RunCounts) {
    const { saved, failures } = record.RunCounts as Record<string, number>
    view.RunCounts = { saved: Number(saved), failures: Number(failures) }
  }
  return encode(view)
}

async function bounded(response: Response) {
  if (!response.ok || !response.body) throw new ServiceError("unavailable")
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return Buffer.concat(chunks)
    length += value.length
    if (length > MAX_BACKUP_ARCHIVE_BYTES) { await reader.cancel(); invalid() }
    chunks.push(value)
  }
}

export function historyBroker(tenant: string, account: string, fetcher: typeof fetch, token: () => Promise<string>, secret: Buffer = randomBytes(32), shutdown?: AbortSignal) {
  // Local storage markers can be the next (possibly hidden) filename.
  type Row = { name: string; prefix: boolean; modified?: string }
  const markers = new Map<string, { actor: string; key: string; marker: string; remaining: Row[] }>()
  const transfers = transferCache(shutdown)
  const verified = new Map<string, string[]>()
  // Scoped to this tenant/account. Revalidate bytes on every new read, including local
  // storage whose timestamps alone are not a reliable validator.
  const parsed = new Map<string, ReturnType<typeof json>>()
  const filesByManifest = new WeakMap<object, Map<string, string | undefined>>()
  return historyOperations((query, rights, actor, signal, progress) =>
    serve(query, rights, actor, new Map(), signal, progress), shutdown)

  async function serve(query: HistoryRequest, rights: Rights, actor: string,
    batch: Map<string, ReturnType<typeof json>>, signal: AbortSignal, progress?: (page: HistoryPage) => void): Promise<HistoryPage> {
    signal.throwIfAborted()
    if (!query || typeof query !== "object") return deny()
    const { container, operation } = query
    if (operation === "batch") {
      if (Object.keys(query).length !== 3 || !Array.isArray(query.names) || !query.names.length || query.names.length > 32) return deny()
      const files = []
      let length = 0
      const started = performance.now()
      const parallel = container === audit || query.names.every(name => typeof name === "string" && name.endsWith("/metadata.json"))
      const width = parallel ? 4 : 1
      const fetchFile = async (name: string) => {
        try {
          const file = await serve({ operation: "get", container, name }, rights, actor, batch, signal)
          if ("continuation" in file || "entries" in file || "files" in file) return deny()
          return file
        } catch (error) {
          if (!(error instanceof ServiceError && error.code === "unverified")) throw error
          return { unverified: true as const }
        }
      }
      for (let start = 0; start < query.names.length; start += width) {
        // Preserve the request order even when later downloads finish first.
        const group = query.names.slice(start, start + width).map(name => fetchFile(name).catch(error => ({ error })))
        for (const pending of group) {
          const file = await pending
          if ("error" in file) {
            if (files.length) return { files }
            throw file.error
          }
          files.push(file)
          if ("data" in file) length += file.data.length
          progress?.({ files: [...files] })
          if (length >= 480000) return { files }
        }
        if (performance.now() - started >= 400) break
      }
      return { files }
    }
    const allowed = operation === "get" ? ["container", "operation", "name", "offset", "digest"] :
      ["container", "operation", "prefix", "marker", "delimiter"]
    if (Object.keys(query).some(key => !allowed.includes(key))) return deny()
    if (![BACKUP_CONTAINER, LARGE_BACKUP_CONTAINER, audit].includes(container) ||
      !can(rights, container === audit ? "audit.read" : "history.list")) deny()
    const base = `https://${account}.blob.core.windows.net/${container}`
    let bearer: Promise<string> | undefined
    const get = async (suffix: string) => {
      const accessToken = await (bearer ??= token())
      signal.throwIfAborted()
      return fetcher(base + suffix, { method: "GET", signal, redirect: "error", headers: {
        "x-ms-version": "2021-12-02", "x-ms-date": new Date().toUTCString(), Authorization: "Bearer " + accessToken,
      } })
    }
    const read = async (name: string) => {
      const response = await get("/" + blobPath(name))
      return response.status === 404 ? null : bounded(response)
    }
    // A flat listing can span many large manifests. Retain only the current folder.
    const manifest = async (folder: string) => {
      if (batch.has(folder)) return batch.get(folder)
      const bytes = await read(folder + "/metadata.json")
      if (!bytes) return null
      const digest = sha(bytes)
      const record = parsed.get(digest) ?? json(bytes)
      if (record?.TenantId !== tenant || record.BackupFolder !== folder) return null
      if (bytes.length <= 8 * 1024 * 1024) {
        if (parsed.size >= 3) parsed.delete(parsed.keys().next().value!)
        parsed.set(digest, record)
      }
      batch.clear()
      batch.set(folder, record)
      return record
    }
    const parse = (name: string) => {
      const logical = logicalBackupName(name)
      const [folder, ...rest] = logical.split("/")
      if (!isBackupName(folder) || backupContainer(folder) !== container || (rest.length && backupBlobName(logical) !== name)) return
      return { folder, path: rest.join("/") }
    }
    const auditName = (name: string) => /^(?:\d{4}\/\d\d\/\d\d\/audit-log-\d{8}(?:-event-[\w-]+)?|job-details\/\d{4}-\d\d-\d\d\/[\w-]+\/\d+)\.json$/.test(name)
    const auditFile = async (name: string) => {
      const bytes = await read(name)
      if (!bytes) return null
      const record = json(bytes)
      if (name.startsWith("job-details/")) return record.tenantId === tenant && Array.isArray(record.items) ? encode({ tenantId: tenant, items: record.items.map(projectItem) }) : null
      if (!Array.isArray(record.entries)) return null
      const entries = record.entries.filter((entry: { user?: { tenantId?: string } }) => entry?.user?.tenantId === tenant)
      return entries.length ? encode({ entries: entries.map(projectEntry), metadata: { entryCount: entries.length } }) : null
    }
    try {
      if (operation === "list") {
        const { prefix = "", delimiter, marker } = query
        if (typeof prefix !== "string" || (prefix && !safe(prefix.replace(/\/$/, ""))) || (delimiter !== undefined && delimiter !== "/")) deny()
        const key = JSON.stringify([actor, container, prefix, delimiter])
        const cursor = marker ? markers.get(marker) : undefined
        if (marker && cursor?.key !== key) deny()
        const params = new URLSearchParams({ restype: "container", comp: "list", prefix, maxresults: "32" })
        if (delimiter) params.set("delimiter", delimiter)
        if (cursor) params.set("marker", cursor.marker)
        let next = cursor?.marker ?? ""
        const rows = cursor?.remaining.slice() ?? []
        if (!rows.length) {
          const response = await get("?" + params)
          if (response.status === 404) return { missing: true }
          const xml = (await bounded(response)).toString()
          if (!xml.includes("</EnumerationResults>")) throw new ServiceError("unavailable")
          next = decodeXml(/<NextMarker>([^<]+)<\/NextMarker>/.exec(xml)?.[1] ?? "")
          if (next.length > 8192) return invalid()
          for (const match of xml.matchAll(/<(BlobPrefix|Blob)>([\s\S]*?)<\/\1>/g)) {
            const part = match[2]!, name = decodeXml(/<Name>([^<]+)<\/Name>/.exec(part)?.[1] ?? "")
            if (rows.length >= 32) return invalid()
            if (name.length <= 1024) rows.push({ name, prefix: match[1] === "BlobPrefix",
              modified: /<Last-Modified>([^<]+)/.exec(part)?.[1]?.slice(0, 128) })
          }
        }
        const entries: Row[] = []
        const started = performance.now()
        while (rows.length) {
          const folders = new Map<string, Promise<unknown>>()
          const group = await Promise.all(rows.splice(0, 4).map(async row => {
            const { name, prefix: directory } = row
            const path = directory ? name.slice(0, -1) : name
            if (!safe(path) || !name.startsWith(prefix)) return
            if (container === audit) return !directory && auditName(name) && await auditFile(name) ? row : undefined
            const info = parse(path)
            if (!info || !readable(rights, info.path + (directory && info.path ? "/" : ""))) return
            if (!folders.has(info.folder)) folders.set(info.folder, manifest(info.folder))
            return await folders.get(info.folder) ? row : undefined
          }))
          signal.throwIfAborted()
          for (const row of group) if (row) entries.push(row)
          if (performance.now() - started >= 1000) break
        }
        if (!next && !rows.length) return { entries }
        const own = [...markers].filter(([, value]) => value.actor === actor)
        if (own.length >= 32) markers.delete(own[0]![0])
        if (markers.size >= 256) markers.delete(markers.keys().next().value!)
        const id = randomUUID()
        markers.set(id, { actor, key, marker: next, remaining: rows })
        return { entries, marker: id }
      }
      if (operation !== "get" || !safe(query.name)) return deny()
      const { name, offset = 0 } = query
      const transferKey = (digest: string) => JSON.stringify([account, container, actor, rights, name, digest])
      const chunk = (bytes: Buffer, digest: string, redacted: boolean) => {
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length || (offset && query.digest !== digest)) invalid()
        const end = Math.min(offset + 192 * 1024, bytes.length)
        return { data: bytes.subarray(offset, end).toString("base64"), size: bytes.length, redacted, digest, next: end < bytes.length ? end : undefined }
      }
      const info = parse(name)
      if (container === audit ? !auditName(name) : !info || !info.path || !readable(rights, info.path)) return deny()
      if (offset && query.digest) {
        const cached = transfers.get(transferKey(query.digest))
        if (cached) return chunk(cached.bytes, query.digest, cached.redacted)
      }
      let bytes: Buffer | null, redacted = false
      if (container === audit) {
        bytes = await auditFile(name)
      } else {
        const { folder, path } = info!
        const record = await manifest(folder)
        if (!record) return { missing: true }
        if (path === "metadata.json") bytes = manifestView(record, rights, secret)
        else if (path === BACKUP_RUN_RECORD_FILE) {
          const body = await read(name)
          if (!body) return { missing: true }
          const run = json(body)
          if (!record.RunId || run.RunId !== record.RunId || run.TenantId !== tenant || run.BackupFolder !== folder) invalid()
          bytes = manifestView(run, rights, secret)
        } else {
          const [type, file, extra] = path.split("/")
          let digest: unknown
          if (path === BACKUP_ASSIGNED_GROUPS_FILE && record.AssignedGroups?.file === path) digest = record.AssignedGroups.sha256
          else if (path === AUDIT_ARCHIVE_FILE) digest = record.AuditArchive?.sha256
          else if (type && file && !extra && !type.startsWith("_")) {
            let files = filesByManifest.get(record)
            if (!files) {
              files = new Map()
              for (const [id, item] of Object.entries<{ file: string; sha256: string }>(record.Items ?? {})) {
                if (!id.includes("/") || typeof item.file !== "string" || item.file.includes("/")) continue
                const key = id.split("/")[0] + "/" + item.file
                files.set(key, files.has(key) ? undefined : item.sha256)
              }
              filesByManifest.set(record, files)
            }
            digest = files.get(path)
          }
          if (container === LARGE_BACKUP_CONTAINER && !digest) {
            bytes = await largeFile(record, path, relative => read(backupBlobName(folder + "/" + relative)), verified)
          } else {
            if (!digest) invalid()
            bytes = await read(name)
            if (!bytes) return { missing: true }
            if (sha(bytes) !== digest) return invalid()
          }
          redacted = !raw(rights, itemFolder(path))
          if (redacted) {
            const value = json(bytes)
            bytes = encode(path.startsWith("_index/") ? value.map((row: Record<string, unknown>) => indexEntry(row, secret)) :
              projectSnapshot(itemFolder(path), value, secret, path.startsWith("_relations/")))
          }
        }
      }
      if (!bytes) return { missing: true }
      signal.throwIfAborted()
      if (bytes.length > MAX_BACKUP_ARCHIVE_BYTES) return invalid()
      const digest = sha(bytes)
      const page = chunk(bytes, digest, redacted)
      if (page.next) transfers.put(transferKey(digest), actor, bytes, redacted)
      return page
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError("unavailable")
    }
  }
}
