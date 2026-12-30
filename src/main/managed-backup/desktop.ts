import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { isAbsolute, resolve } from "node:path"
import { isStableBackupFolder } from "../backup/lab-folder"
import type { BackupKeys } from "../backup/keys"
import type { CopyIntent } from "../backup/engine"
import type { StagingHold } from "../backup/copy-staging"
import type { KeyValueStore } from "../storage/secure-store"
import { copySummary, unfinishedCopies, type CopyAction, type CopyLocation, type CopyStatus, type S3Location } from "../../shared/managed-backup"
import { isGuid } from "../../shared/security"
import { can, WORKLOADS, type Rights } from "../../shared/managed-access"
import { CopyQueue, recoveryLocation, reviewStoredCopy } from "./copies"
import { validCopyLocations } from "./locations"
import { checkDestination, folderTarget, inspectS3, s3ErrorMessage, s3Target } from "./targets"

type Config = { id: string; location: CopyLocation }
interface Options {
  store: KeyValueStore
  keys: BackupKeys
  path: string
  primary: () => string
  guard?: (path: string) => void
  authorize?: (tenant: string) => Promise<void>
  afterDelivery?: (tenant: string) => void
  allowed: (tenant: string) => boolean
  busy?: (tenant: string) => boolean
  release?: (hold: StagingHold) => Promise<void>
  source: (intent: CopyIntent) => (path: string) => Promise<Buffer>
  account: (tenant: string) => string | undefined
}

// Recovery can use the current catalog without exposing configuration or transfer diagnostics.
export function visibleCopyStatus(status: CopyStatus, rights?: Rights): CopyStatus {
  if (!rights || can(rights, "config.edit")) return status
  if (!can(rights, "raw.export", WORKLOADS)) return { pending: 0, failed: 0 }
  if (status.destinations) return { pending: 0, failed: 0, destinations: status.destinations.map(item => visibleCopyStatus(item, rights)) }
  const { destinationId, location, lastObject, lastBackup, capturedAt, lastVerified } = status
  return { pending: 0, failed: 0, destinationId, location: location && recoveryLocation(location), lastObject, lastBackup, capturedAt, lastVerified }
}

// Recovery can start with an explicit source tenant on an empty machine. It never
// grants access to configured destinations, queues, profiles or Microsoft tokens.
export function copyRequestTenant(tenant: unknown, action: CopyAction, connected: (id: unknown) => string) {
  if (!isGuid(tenant)) throw new Error("Enter the source tenant ID.")
  if (action.offline === true) {
    if (action.destinationId !== undefined || !(action.action === "openIndex" || action.action === "file" ||
        (action.action === "recover" && action.source?.kind === "s3"))) throw new Error("Choose a recovery object")
    return tenant.toLowerCase()
  }
  return connected(tenant).toLowerCase()
}

export function checkedS3(input: S3Location): S3Location {
  const { bucket, owner, region, prefix, kmsKey, format } = input
  if (format !== undefined && format !== "json" && format !== "encrypted") throw new Error("Invalid S3 destination")
  if (![bucket, owner, region, prefix, kmsKey ?? ""].every(field => typeof field === "string" && field.length < 1024)) throw new Error("Invalid S3 destination")
  const location = { kind: "s3" as const, bucket, owner, region, prefix, ...(format && { format }), ...(kmsKey ? { kmsKey } : {}) }
  s3Target({ ...location, id: randomUUID() }).close?.()
  return location
}

export function sameCopyLocation(a: CopyLocation, b: CopyLocation): boolean {
  if (a.kind === "folder" && b.kind === "folder") return resolve(a.root) === resolve(b.root)
  return a.kind === "s3" && b.kind === "s3" && a.bucket === b.bucket && a.prefix === b.prefix &&
    a.region === b.region && a.owner === b.owner && a.kmsKey === b.kmsKey && (a.format ?? "encrypted") === (b.format ?? "encrypted")
}

function readableJson(location: CopyLocation) {
  return location.kind === "s3" && location.format === "json"
}

export class DesktopCopies {
  private database?: DatabaseSync
  private outbox?: CopyQueue
  private reading = new Set<string>()
  private delivering = new Map<string, Promise<void>>()
  private releasing = new Map<string, boolean>()
  constructor(private options: Options) {}

  close() {
    if (this.delivering.size || this.releasing.size) throw new Error("Wait for active work to finish and try again.")
    this.database?.close()
    this.database = undefined
    this.outbox = undefined
  }

  private get queue() {
    if (!this.outbox) {
      this.database = new DatabaseSync(this.options.path)
      this.database.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL")
      this.outbox = new CopyQueue(this.database)
      // This database belongs to the single desktop instance. Only unpublished segments can be orphaned.
      this.database.exec("DELETE FROM segments WHERE NOT EXISTS (SELECT 1 FROM copies WHERE name=batch AND payload IS NOT NULL)")
    }
    return this.outbox
  }

  private key(tenant: string) {
    if (!isGuid(tenant)) throw new Error("Choose a tenant")
    return "copies." + tenant.toLowerCase()
  }

  configs(tenant: string): Config[] {
    const raw = this.options.store.get(this.key(tenant))
    if (!raw) return []
    try {
      const saved = JSON.parse(raw)
      const list = saved.destinations ?? [saved]
      if (!Array.isArray(list) || !list.length || list.length > 3) throw new Error()
      const configs = list.map(({ id, jsonId, location }): Config => {
        if (location.kind === "s3" && location.format === "json") {
          if (isGuid(jsonId)) return { id: jsonId, location }
        } else if (isGuid(id) && (location.kind === "folder" || (location.kind === "s3" && (location.format === undefined || location.format === "encrypted")))) {
          return { id, location }
        }
        throw new Error()
      })
      if (validCopyLocations(configs.map(c => c.location)) && new Set(configs.map(c => c.id)).size === configs.length) return configs
    } catch { /* Report damaged settings without exposing their contents. */ }
    throw new Error("Review the secondary destination in Storage and recovery. Its settings could not be read.")
  }

  config(tenant: string, destinationId?: string): Config | null {
    const list = this.configs(tenant)
    if (destinationId === undefined && list.length <= 1) return list[0] ?? null
    const config = list.find(c => c.id === destinationId)
    if (!config) throw new Error("The destination changed. Review it again.")
    return config
  }

  private problemKey(tenant: string, id: string) {
    return this.key(tenant) + "." + id
  }

  private target({ id, location }: Config) {
    if (location.kind === "s3") return s3Target({ id, ...location })
    if (location.kind !== "folder" || !isAbsolute(location.root)) throw new Error("Choose a secondary folder")
    this.options.guard?.(location.root)
    const primary = this.options.primary()
    if (isStableBackupFolder(location.root, primary) || isStableBackupFolder(primary, location.root)) throw new Error("Choose a separate folder outside the primary backup folder.")
    return folderTarget(id, location.root)
  }

  abandon(tenant: string, expected: string) {
    if (!this.config(tenant, expected) || this.delivering.has(expected)) throw new Error("Wait for active work to finish and try again.")
    this.queue.abandon(expected, tenant)
    this.options.store.set(this.problemKey(tenant, expected) + ".abandoned", new Date().toISOString())
    this.configure(tenant, null, expected)
  }

  /** Adding never replaces a destination. Editing pins the exact destination approved by the operator. */
  private checkChange(list: Config[], location: CopyLocation, destinationId?: string) {
    const previous = list.find(c => c.id === destinationId)
    if (destinationId !== undefined && previous?.location.kind !== location.kind) throw new Error("The destination changed. Review it again.")
    const locations = list.filter(c => c !== previous).map(c => c.location)
    if (!validCopyLocations([...locations, location], location.kind === "folder")) {
      throw new Error("Choose one S3 destination and up to two separate folders. Folders cannot contain each other.")
    }
    return previous
  }

  async enroll(tenant: string, location: CopyLocation, destinationId?: string) {
    if (!this.options.allowed(tenant)) throw new Error("Secondary copies require Pro or Enterprise.")
    if (!readableJson(location) && !this.options.keys.recoveryExportRecorded("current")) throw new Error("Activate Pro or Enterprise and save the current recovery key.")
    const current = this.checkChange(this.configs(tenant), location, destinationId)
    if (current && unfinishedCopies(this.queue.status(current.id, tenant))) throw new Error("Finish pending transfers first.")
    const target = this.target({ id: randomUUID(), location })
    try { await checkDestination(target) }
    catch (error) {
      const problem = location.kind === "s3" ? s3ErrorMessage(error) : undefined
      throw new Error(problem ?? "Could not write and read back a check file. Verify destination, credentials and permissions.")
    }
    finally { target.close?.() }
    await this.options.authorize?.(tenant)
    if (this.options.busy?.(tenant)) throw new Error("Wait for this backup to finish.")
    this.configure(tenant, location, destinationId)
  }

  configure(tenant: string, location: CopyLocation | null, destinationId?: string) {
    const list = this.configs(tenant)
    const previous = location ? this.checkChange(list, location, destinationId) : this.config(tenant, destinationId)
    if (previous && (this.delivering.has(previous.id) || unfinishedCopies(this.queue.status(previous.id, tenant)))) {
      throw new Error("Finish pending transfers before changing the destination. Copies cannot be redirected.")
    }
    const next = list.filter(c => c.id !== previous?.id)
    if (location) {
      if (!this.options.allowed(tenant)) throw new Error("Secondary copies require Pro or Enterprise.")
      if (!readableJson(location) && !this.options.keys.recoveryExportRecorded("current")) throw new Error("Save your current recovery key before enabling secondary copies.")
      const config = { id: previous && sameCopyLocation(previous.location, location) ? previous.id : randomUUID(), location }
      this.target(config).close?.()
      next.push(config)
    }
    // Preserve the single-destination layout. Older versions must never deliver
    // encrypted catalogs into a JSON queue or pick an arbitrary destination.
    const saved = next.map(c => readableJson(c.location) ? { jsonId: c.id, location: c.location } : c)
    const key = this.key(tenant)
    if (saved.length) this.options.store.set(key, JSON.stringify(saved.length === 1 ? saved[0] : { destinations: saved }))
    else this.options.store.delete(key)
    if (previous) {
      this.options.store.delete(this.problemKey(tenant, previous.id) + ".problem")
      this.options.store.delete(this.problemKey(tenant, previous.id) + ".transfer")
    }
    this.options.store.delete(key + ".problem")
    this.options.store.delete(key + ".transfer")
  }

  recoveryPage(tenant: string, before?: number, destinationId?: string) {
    const config = this.config(tenant, destinationId)
    if (config) return this.queue.recoveryPage(config.id, tenant, config.location, before)
  }

  async inspect(tenant: string, destinationId?: string): Promise<CopyStatus> {
    const config = this.config(tenant, destinationId)
    const current = this.status(tenant, destinationId)
    if (config?.location.kind !== "s3") return current
    const bucketStatus = await inspectS3({ id: config.id, ...config.location }, current.lastObject)
    const status = this.status(tenant, config.id)
    return status.lastObject === current.lastObject ? { ...status, bucketStatus } : status
  }

  status(tenant: string, destinationId?: string): CopyStatus {
    const list = this.configs(tenant)
    if (destinationId !== undefined && !list.some(c => c.id === destinationId)) throw new Error("The destination changed. Review it again.")
    return copySummary(list.filter(c => destinationId === undefined || c.id === destinationId).map(config => {
      const key = this.problemKey(tenant, config.id)
      const problem = this.options.store.get(key + ".problem") ?? this.options.store.get(key + ".transfer") ??
        (list.length === 1 ? this.options.store.get(this.key(tenant) + ".problem") ?? this.options.store.get(this.key(tenant) + ".transfer") : null)
      return { destinationId: config.id, location: config.location, ...this.queue.status(config.id, tenant), problem: problem ?? undefined }
    }))
  }

  waiting(tenant: string, except?: string) {
    return this.queue.waiting(tenant.toLowerCase(), except)
  }

  readingPrimary() { return this.reading.size > 0 }

  cancelIntent(job: string) {
    this.outbox?.cancelIntent(job)
  }

  prepare(run: CopyIntent, expectedIds: string | string[]) {
    const tenant = run.tenantId.toLowerCase()
    if (!this.options.allowed(tenant)) return
    const ids = typeof expectedIds === "string" ? [expectedIds] : expectedIds
    let failure: unknown
    for (const config of this.configs(tenant)) {
      if (!ids.includes(config.id)) continue
      const problem = this.problemKey(tenant, config.id) + ".problem"
      try {
        if (!readableJson(config.location) && !this.options.keys.recoveryExportRecorded("current")) throw new Error("Save the current recovery key")
        const account = this.options.account(tenant)
        if (!account || account !== run.storageAccountName) throw new Error("Primary changed")
        this.queue.prepare(config.id, run, this.options.keys.keyring()[0]!)
        this.options.store.delete(problem)
        this.options.store.delete(this.key(tenant) + ".problem")
      } catch (error) {
        failure = error
        this.options.store.set(problem, "Could not stage " + run.backupId + ". Check disk space and save the current recovery key, then run another backup.")
      }
    }
    if (failure) throw failure
  }

  async deliver(tenant: string, retry = false, destinationId?: string): Promise<void> {
    // A previous run may have staged every destination before access changed.
    void this.releaseReadyHolds(tenant.toLowerCase())
    await this.options.authorize?.(tenant)
    try {
      await this.deliverAuthorized(tenant, retry, destinationId)
    } finally {
      this.options.afterDelivery?.(tenant)
    }
  }

  private async releaseReadyHolds(tenant: string) {
    if (!this.options.release) return
    // A delivery can finish staging while an earlier publish is still in flight.
    // Coalesce overlapping requests and recheck the queue's readiness predicate.
    if (this.releasing.has(tenant)) {
      this.releasing.set(tenant, true)
      return
    }
    try {
      do {
        this.releasing.set(tenant, false)
        await this.queue.releaseHolds(tenant, () => this.options.keys.existingKeyring(), this.options.release)
      } while (this.releasing.get(tenant))
    } catch {
      console.warn("[copies] Could not release staging holds. Will retry on the next poll.")
    } finally {
      this.releasing.delete(tenant)
    }
  }

  private async deliverAuthorized(tenant: string, retry: boolean, destinationId?: string) {
    const list = destinationId === undefined ? this.configs(tenant) : [this.config(tenant, destinationId)!]
    const results = await Promise.allSettled(list.map(async config => {
      const active = this.delivering.get(config.id)
      if (active) {
        if (!retry) return active
        await active.catch(() => undefined)
        return this.deliver(tenant, true, config.id)
      }
      const task = this.drain(tenant, config, retry).finally(() => this.delivering.delete(config.id))
      this.delivering.set(config.id, task)
      return task
    }))
    void this.releaseReadyHolds(tenant.toLowerCase())
    for (const result of results) if (result.status === "rejected") throw result.reason
  }

  private async drain(tenant: string, config: Config, retry: boolean) {
    if (!this.options.allowed(tenant)) return
    if (retry) this.queue.retry(config.id, tenant)
    if (!this.queue.status(config.id, tenant).pending) return
    const keys = this.options.keys.existingKeyring()
    let failure: unknown
    for (let i = 0; i < 10 && this.options.allowed(tenant); i++) {
      this.reading.add(config.id)
      try {
        if (!await this.queue.materialize(config.id, tenant, keys, intent => {
          if (this.options.account(tenant) !== intent.storageAccountName) throw new Error("Primary changed")
          return this.options.source(intent)
        })) break
      } catch (error) { failure = error } finally { this.reading.delete(config.id) }
    }
    const target = this.target(config)
    try {
      for (let i = 0; i < 10 && this.options.allowed(tenant); i++) {
        if (!await this.queue.deliverNext(target, tenant, Date.now(), this.options.keys.existingKeyring())) break
      }
      if (config.location.kind === "s3" && !failure && !this.queue.status(config.id, tenant).pending) {
        this.options.store.delete(this.problemKey(tenant, config.id) + ".transfer")
        this.options.store.delete(this.key(tenant) + ".transfer")
      }
    } catch (error) {
      const message = config.location.kind === "s3" && s3ErrorMessage(error)
      if (message) this.options.store.set(this.problemKey(tenant, config.id) + ".transfer", message)
      throw error
    } finally { target.close?.() }
    if (failure) throw failure
  }

  async review(tenant: string, name: string, backup: string, source?: S3Location, destinationId?: string) {
    const config = source ? { id: randomUUID(), location: checkedS3(source) } : this.config(tenant, destinationId)
    const json = config && readableJson(config.location)
    if (!config || typeof name !== "string" || !(json ? /^[a-f0-9]{64}\.json$/ : /^[a-f0-9]{64}\.tvc$/).test(name) || typeof backup !== "string") throw new Error("Choose a recovery object")
    const target = this.target(config)
    try {
      // Keep SDK diagnostics out of both passes of a streamed import.
      if (config.location.kind === "s3") {
        const read = target.read.bind(target)
        target.read = async object => {
          try { return await read(object) }
          catch (error) { throw new Error(s3ErrorMessage(error) ?? "Could not read the backup from S3.") }
        }
      }
      const archive = await reviewStoredCopy(target, name, json ? [] : this.options.keys.existingKeyring(), tenant, backup)
      // The second pass of a streamed import also uses this target.
      return { ...archive, close: () => target.close?.() }
    } catch (error) { target.close?.(); throw error }
  }
}

// A background poll should raise one local notice per hold, even if delivery keeps failing.
export function copyHoldAlerts(notify: (tenant: string, shared: boolean) => void) {
  const warned = new Set<string>()
  return (tenant: string, shared: boolean, status?: CopyStatus) => {
    const key = tenant.toLowerCase() + ":" + shared
    if (!status?.needsAttention) warned.delete(key)
    else if (!warned.has(key)) {
      warned.add(key)
      notify(tenant, shared)
    }
  }
}
