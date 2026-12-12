import { backupStoragePath, isLargeBackup } from "../../shared/backup-storage"
import { readJsonCapped } from "../../shared/capped-body"
import { MAX_BACKUP_ARCHIVE_BYTES } from "../../shared/constants"
import { itemsOf, type BackupItems } from "../../shared/intune/backup-changes"
import { isBackupName } from "../../shared/intune/backup-names"
import { backupReadCoverage } from "../../shared/intune/backup-read-coverage"
import { manifestStatus } from "../../shared/intune/backup-status"
import { restoreCapability, typeForFolder, type Item } from "../../shared/intune/registry"
import { indexPath, largeIndexes, LARGE_SHARD_ITEMS, readIndexShard } from "../../shared/large-backup"
import { isGraphId } from "../../shared/security"
import { readOwnedBackup, type BackupOwnerRead } from "../../portal/lib/policies/backup-owner"
import { validPolicyPath } from "../../portal/lib/policies/restore"
import { McpRequestError } from "./route-adapter"

export type ItemRef = { folder: string; itemId: string }
export interface BackupItem extends ItemRef {
  path: string
  displayName: string
  fingerprint: string
}

export interface ReadContext {
  tenantId: string
  appId: string
  clientSecret: string
  storageAccountName: string
  signal: AbortSignal
}

const readBlob = (ctx: ReadContext, token: string, name: string) =>
  fetch(`https://${ctx.storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, {
    headers: { "x-ms-version": "2021-12-02", authorization: `Bearer ${token}` },
    signal: ctx.signal,
  })

export async function delegatedToken(ctx: ReadContext, resource: "storage.azure.com" | "graph.microsoft.com", forceRefresh = false): Promise<string> {
  const response = await fetch(`https://login.microsoftonline.com/${ctx.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: ctx.appId, client_secret: ctx.clientSecret, scope: `https://${resource}/.default`,
      grant_type: "client_credentials", force_refresh: String(forceRefresh),
    }),
    signal: ctx.signal,
  })
  if (!response.ok) throw new McpRequestError(response.status === 403 ? 403 : 401, "Sign in to this tenant in TenuVault.")
  const { access_token } = await response.json()
  if (typeof access_token !== "string" || !access_token) throw new McpRequestError(401, "Sign in to this tenant in TenuVault.")
  return access_token
}

function backupItem(backupId: string, folder: string, itemId: string, file: string, fingerprint: string, displayName?: string): BackupItem {
  const path = `${backupId}/${folder}/${file}`
  if (!isGraphId(itemId) || !validPolicyPath(path, backupId) || file === ".json" || !fingerprint) {
    throw new McpRequestError(409, "The backup has an invalid inventory entry.")
  }
  return { folder, itemId, path, fingerprint, displayName: (typeof displayName === "string" && displayName || file.slice(0, -5)).slice(0, 512) }
}

export function publicItem({ folder, itemId, displayName, fingerprint }: BackupItem) {
  const type = typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
  return { folder, itemId, displayName, fingerprint, workloadType: type?.area, restoreCapability: type && restoreCapability(type) }
}

export class McpBackupReader {
  private readonly ordinary: BackupItems
  readonly indexes: ReturnType<typeof largeIndexes>

  private constructor(
    readonly backupId: string,
    readonly metadata: Record<string, unknown>,
    readonly owned: boolean,
    private readonly blob: (name: string) => Promise<Response>,
  ) {
    this.ordinary = itemsOf(metadata) ?? {}
    this.indexes = largeIndexes(metadata)
  }

  static async open(ctx: ReadContext, token: string, backupId: string): Promise<McpBackupReader> {
    if (!isBackupName(backupId)) throw new McpRequestError(400, "Invalid backup ID.")
    const blob = (name: string) => readBlob(ctx, token, name)
    return this.fromOwnership(backupId, await readOwnedBackup(blob, backupId, ctx.tenantId, ctx.storageAccountName), blob)
  }

  static fromOwnership(backupId: string, result: BackupOwnerRead, blob: (name: string) => Promise<Response>): McpBackupReader {
    if (!result.ok) throw new McpRequestError(result.status, result.status === 403 ? "The backup is unavailable to this tenant." : "The backup ownership records could not be read.")
    if (!result.owned) throw new McpRequestError(403, "The backup does not identify this tenant.")
    if (!result.metadata) throw new McpRequestError(404, "The backup has no readable manifest.")
    return new McpBackupReader(backupId, result.metadata, result.owned, blob)
  }

  async *items(folder?: string, offset = 0): AsyncGenerator<BackupItem> {
    for (const [key, entry] of Object.entries(this.ordinary)) {
      const [type, id, ...extra] = key.split("/")
      if (!type || !id || extra.length || (folder && folder !== type) || Object.hasOwn(this.indexes, type)) continue
      if (offset > 0) { offset--; continue }
      yield backupItem(this.backupId, type, id, entry.file, entry.hash, entry.displayName)
    }
    for (const [type, index] of Object.entries(this.indexes)) {
      if ((folder && folder !== type) || !index.complete) continue
      if (offset >= index.count) { offset -= index.count; continue }
      let previous = ""
      for (let shard = Math.floor(offset / LARGE_SHARD_ITEMS); shard < index.shards; shard++) {
        const entries = await this.shard(type, shard, previous)
        previous = entries.at(-1)?.id ?? previous
        for (const entry of entries.slice(offset % LARGE_SHARD_ITEMS)) {
          yield backupItem(this.backupId, type, entry.id, entry.file, entry.hash, entry.displayName)
        }
        offset = 0
      }
    }
  }

  async page(folder: string | undefined, offset: number, limit: number) {
    const items: BackupItem[] = []
    for await (const item of this.items(folder, offset)) {
      if (items.length === limit) return { items, nextOffset: offset + limit }
      items.push(item)
    }
    return { items, nextOffset: null }
  }

  async details(folder: string | undefined, offset: number, limit: number) {
    const { selected, readable, legacyReadFailure } = backupReadCoverage(this.metadata)
    const { ItemCounts, Scope, Coverage, Failures, CompanionBackup } = this.metadata
    const { items, nextOffset } = await this.page(folder, offset, limit)
    return {
      backupId: this.backupId, layout: isLargeBackup(this.backupId) ? "large" : "ordinary",
      status: manifestStatus(this.metadata), folderCounts: ItemCounts ?? {},
      scope: Scope, coverage: Coverage, failures: Failures, companionBackupId: CompanionBackup,
      omissions: selected.filter(type => !readable.has(type)), legacyReadFailure,
      inventoryAvailable: itemsOf(this.metadata) !== null || Object.keys(this.indexes).length > 0,
      items: items.map(publicItem), nextOffset,
    }
  }

  async find({ folder, itemId }: ItemRef): Promise<BackupItem | undefined> {
    const index = Object.hasOwn(this.indexes, folder) ? this.indexes[folder] : undefined
    if (!index) {
      const key = `${folder}/${itemId}`
      if (!Object.hasOwn(this.ordinary, key)) return
      const entry = this.ordinary[key]!
      return backupItem(this.backupId, folder, itemId, entry.file, entry.hash, entry.displayName)
    }
    if (!index.complete) return
    const id = itemId.toLowerCase()
    let low = 0
    let high = index.shards - 1
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const entries = await this.shard(folder, middle)
      if (id < entries[0]!.id.toLowerCase()) high = middle - 1
      else if (id > entries.at(-1)!.id.toLowerCase()) low = middle + 1
      else {
        const entry = entries.find(candidate => candidate.id.toLowerCase() === id)
        if (entry) return backupItem(this.backupId, folder, entry.id, entry.file, entry.hash, entry.displayName)
        return
      }
    }
  }

  async snapshot(item: BackupItem): Promise<Item> {
    const value = await this.read(item.path)
    if (!value || typeof value !== "object" || Array.isArray(value) || (value as Item).id !== item.itemId) {
      throw new McpRequestError(409, "The snapshot does not match the backup inventory.")
    }
    return value as Item
  }

  private async shard(folder: string, shard: number, previous?: string) {
    const index = this.indexes[folder]!
    return readIndexShard(await this.read(`${this.backupId}/${indexPath(folder, shard)}`), Math.min(LARGE_SHARD_ITEMS, index.count - shard * LARGE_SHARD_ITEMS), previous)
  }

  private async read(path: string): Promise<unknown> {
    const response = await this.blob(path)
    if (!response.ok) throw new McpRequestError(409, "A backup file could not be read.")
    const result = await readJsonCapped(response, MAX_BACKUP_ARCHIVE_BYTES)
    if (result.kind !== "json") throw new McpRequestError(409, "A backup file could not be parsed within the read limit.")
    return result.value
  }
}
