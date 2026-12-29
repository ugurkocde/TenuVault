import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { isAbsolute, resolve } from "node:path"
import { isStableBackupFolder } from "../backup/lab-folder"
import type { BackupKeys } from "../backup/keys"
import type { CopyIntent } from "../backup/engine"
import type { KeyValueStore } from "../storage/secure-store"
import { unfinishedCopies, type CopyLocation, type CopyStatus, type S3Location } from "../../shared/managed-backup"
import { isGuid } from "../../shared/security"
import { can, WORKLOADS, type Rights } from "../../shared/managed-access"
import { CopyQueue, recoveryLocation, reviewStoredCopy } from "./copies"
import { checkDestination, folderTarget, inspectS3, s3ErrorMessage, s3Target } from "./targets"

type Config = { id: string; location: CopyLocation }
interface Options {
  store: KeyValueStore
  keys: BackupKeys
  path: string
  primary: () => string
  guard?: (path: string) => void
  authorize?: (tenant: string) => Promise<void>
  allowed: (tenant: string) => boolean
  source: (intent: CopyIntent) => (path: string) => Promise<Buffer>
  account: (tenant: string) => string | undefined
}

// Recovery can use the current catalog without exposing configuration or transfer diagnostics.
export function visibleCopyStatus(status: CopyStatus, rights?: Rights): CopyStatus {
  if (!rights || can(rights, "config.edit")) return status
  if (!can(rights, "raw.export", WORKLOADS)) return { pending: 0, failed: 0 }
  const { location, lastObject, lastBackup, capturedAt, lastVerified } = status
  return { pending: 0, failed: 0, location: location && recoveryLocation(location), lastObject, lastBackup, capturedAt, lastVerified }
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
  constructor(private options: Options) {}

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

  config(tenant: string): Config | null {
    const raw = this.options.store.get(this.key(tenant))
    if (!raw) return null
    try {
      const { id, jsonId, location } = JSON.parse(raw)
      if (location.kind === "s3" && location.format === "json") {
        if (isGuid(jsonId)) return { id: jsonId, location }
      } else if (isGuid(id) && (location.kind === "folder" || (location.kind === "s3" && (location.format === undefined || location.format === "encrypted")))) {
        return { id, location }
      }
    } catch { /* Report damaged settings without exposing their contents. */ }
    throw new Error("Review the secondary destination in Storage and recovery. Its settings could not be read.")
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
    const current = this.config(tenant)
    if (!current || current.id !== expected || this.delivering.has(tenant)) throw new Error("Wait for active work to finish and try again.")
    this.queue.abandon(expected, tenant)
    this.options.store.set(this.key(tenant) + ".abandoned", new Date().toISOString())
    this.configure(tenant, null)
  }

  async enroll(tenant: string, location: CopyLocation) {
    if (!this.options.allowed(tenant)) throw new Error("Secondary copies require Pro or Enterprise.")
    if (!readableJson(location) && !this.options.keys.recoveryExportRecorded("current")) throw new Error("Activate Pro or Enterprise and save the current recovery key.")
    const current = this.config(tenant)
    if (current && unfinishedCopies(this.queue.status(current.id, tenant))) throw new Error("Finish pending transfers first.")
    const target = this.target({ id: randomUUID(), location })
    try { await checkDestination(target) }
    catch (error) {
      const problem = location.kind === "s3" ? s3ErrorMessage(error) : undefined
      throw new Error(problem ?? "Could not write and read back a check file. Verify destination, credentials and permissions.")
    }
    finally { target.close?.() }
    if (this.config(tenant)?.id !== current?.id) throw new Error("The destination changed. Review it again.")
    this.configure(tenant, location)
  }

  configure(tenant: string, location: CopyLocation | null) {
    const previous = this.config(tenant)
    if (this.delivering.has(tenant) || (previous && unfinishedCopies(this.queue.status(previous.id, tenant)))) {
      throw new Error("Finish pending transfers before changing the destination. Copies cannot be redirected.")
    }
    if (!location) this.options.store.delete(this.key(tenant))
    else {
      if (!this.options.allowed(tenant)) throw new Error("Secondary copies require Pro or Enterprise.")
      if (!readableJson(location) && !this.options.keys.recoveryExportRecorded("current")) throw new Error("Save your current recovery key before enabling secondary copies.")
      const config = { id: previous && sameCopyLocation(previous.location, location) ? previous.id : randomUUID(), location }
      this.target(config).close?.()
      // Older versions must not deliver encrypted catalogs into a JSON queue on downgrade.
      const saved = readableJson(location) ? { jsonId: config.id, location } : config
      this.options.store.set(this.key(tenant), JSON.stringify(saved))
    }
    this.options.store.delete(this.key(tenant) + ".problem")
    this.options.store.delete(this.key(tenant) + ".transfer")
  }

  recoveryPage(tenant: string, before?: number) {
    const config = this.config(tenant)
    if (config) return this.queue.recoveryPage(config.id, tenant, config.location, before)
  }

  async inspect(tenant: string): Promise<CopyStatus> {
    const config = this.config(tenant)
    const current = this.status(tenant)
    if (config?.location.kind !== "s3") return current
    const bucketStatus = await inspectS3({ id: config.id, ...config.location }, current.lastObject)
    const status = this.status(tenant)
    return this.config(tenant)?.id === config.id && status.lastObject === current.lastObject ? { ...status, bucketStatus } : status
  }

  status(tenant: string): CopyStatus {
    const config = this.config(tenant)
    if (!config) return { pending: 0, failed: 0 }
    const problem = this.options.store.get(this.key(tenant) + ".problem") ?? this.options.store.get(this.key(tenant) + ".transfer") ?? undefined
    return { location: config.location, ...this.queue.status(config.id, tenant), problem }
  }

  waiting(tenant: string, except?: string) {
    return this.queue.waiting(tenant.toLowerCase(), except)
  }

  readingPrimary() { return this.reading.size > 0 }

  cancelIntent(job: string) {
    this.outbox?.cancelIntent(job)
  }

  prepare(run: CopyIntent, expectedId: string) {
    const tenant = run.tenantId.toLowerCase()
    const config = this.config(tenant)
    if (!config || config.id !== expectedId || !this.options.allowed(tenant)) return
    const problem = this.key(tenant) + ".problem"
    try {
      if (!readableJson(config.location) && !this.options.keys.recoveryExportRecorded("current")) throw new Error("Save the current recovery key")
      const account = this.options.account(tenant)
      if (!account || account !== run.storageAccountName) throw new Error("Primary changed")
      this.queue.prepare(config.id, run, this.options.keys.keyring()[0]!)
      this.options.store.delete(problem)
    } catch (error) {
      this.options.store.set(problem, "Could not stage " + run.backupId + ". Check disk space and save the current recovery key, then run another backup.")
      throw error
    }
  }

  deliver(tenant: string, retry = false) {
    const active = this.delivering.get(tenant)
    if (active) return active
    const task = this.drain(tenant, retry).finally(() => this.delivering.delete(tenant))
    this.delivering.set(tenant, task)
    return task
  }

  private async drain(tenant: string, retry: boolean) {
    const config = this.config(tenant)
    if (!config || !this.options.allowed(tenant)) return
    await this.options.authorize?.(tenant)
    if (retry) this.queue.retry(config.id, tenant)
    if (!this.queue.status(config.id, tenant).pending) return
    const keys = this.options.keys.existingKeyring()
    let failure: unknown
    for (let i = 0; i < 10 && this.options.allowed(tenant); i++) {
      this.reading.add(tenant)
      try {
        if (!await this.queue.materialize(config.id, tenant, keys, intent => {
          if (this.options.account(tenant) !== intent.storageAccountName) throw new Error("Primary changed")
          return this.options.source(intent)
        })) break
      } catch (error) { failure = error } finally { this.reading.delete(tenant) }
    }
    const target = this.target(config)
    try {
      for (let i = 0; i < 10 && this.options.allowed(tenant); i++) {
        if (!await this.queue.deliverNext(target, tenant, Date.now(), this.options.keys.existingKeyring())) break
      }
      if (config.location.kind === "s3" && !failure && !this.queue.status(config.id, tenant).pending) {
        this.options.store.delete(this.key(tenant) + ".transfer")
      }
    } catch (error) {
      const message = config.location.kind === "s3" && s3ErrorMessage(error)
      if (message) this.options.store.set(this.key(tenant) + ".transfer", message)
      throw error
    } finally { target.close?.() }
    if (failure) throw failure
  }

  async review(tenant: string, name: string, backup: string, source?: S3Location) {
    const config = source ? { id: randomUUID(), location: checkedS3(source) } : this.config(tenant)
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
