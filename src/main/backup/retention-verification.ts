import { COPY_HOLD, COPY_READY, BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_OWNER_FILE, BACKUP_RUN_RECORD_FILE } from "../../shared/constants"
import { hasCompleteMembership, parseAssignedGroupsFile } from "../../shared/intune/assigned-groups"
import { AUDIT_ARCHIVE_FILE, auditArchive } from "../../shared/intune/audit-archive"
import { largeIndexes, type LargeEntry } from "../../shared/large-backup"
import { typeForFolder, type Item } from "../../shared/intune/registry"
import { backupTypeUse } from "../../shared/services/backup-use"
import { isSafeArchivePath } from "../../shared/security"
import { snapshotHash } from "../../portal/lib/policies/backup-manifest"
import type { OwnershipFile } from "../../shared/backup-ownership"
import { type BlobWriter, type RetentionBlob } from "./blob-writer"
import { retentionIdentity, type VerificationProgress } from "./retention-progress"
import { BackupFingerprintMismatch, largeFiles } from "./large-files"
import { matchesStagingRecord } from "./copy-staging"

export interface VerifiedHalf {
  staging?: boolean
  blobs: Map<string, string>
  listing: Awaited<ReturnType<BlobWriter["listFolder"]>>
  counts: Map<string, number>
  /** Authenticated group snapshots with a full member list or a dynamic rule. */
  completeGroups?: string[]
}

/** Conflicting manifest evidence invalidates the entire retention plan. */
export class RetentionManifestMismatch extends Error {}

/** The listing supplies deletion identities, never the expected inventory. */
export async function verifyHalf(storage: BlobWriter, prefix: string, manifest: Record<string, unknown> | null, listing?: VerifiedHalf["listing"], expectedOwner?: OwnershipFile, progress?: VerificationProgress, keyFingerprint?: string): Promise<VerifiedHalf> {
  listing ??= await storage.listFolder(prefix)
  const remaining = new Set(listing.blobs)
  const staging = remaining.has(prefix + COPY_HOLD) && !remaining.has(prefix + COPY_READY)
  const blobs = new Map<string, string>()
  const listedIdentities = [...remaining].sort().map(name => [name, listing.etags.get(name)])
  const receiptIdentity = (evidence: unknown[]) => retentionIdentity([prefix, ...evidence, keyFingerprint])
  const listedIdentity = progress && listedIdentities.every(([, etag]) => etag) && remaining.size === listing.blobs.length
    ? receiptIdentity([manifest, expectedOwner, listedIdentities]) : undefined
  // Older receipts did not record group coverage. Re-read those files once.
  if (listedIdentity && progress?.complete?.identity === listedIdentity &&
    (manifest?.AssignedGroups === undefined || progress.complete.completeGroups !== undefined)) {
    return { blobs: new Map(listing.etags), listing, counts: new Map(progress.complete.counts), completeGroups: progress.complete.completeGroups, staging }
  }
  // A sealed read is reusable only if it was opened with the keyring in the receipt.
  let unmatchedAuthentication = 0
  let lastRead: RetentionBlob | undefined
  const reject = (name: string): never => { throw new Error(`${prefix}${name} could not be verified for retention.`) }
  const read = async (name: string) => {
    const path = prefix + name
    if (!remaining.delete(path)) reject(name)
    lastRead = await storage.readForRetention(path)
    blobs.set(path, lastRead.etag)
    if (lastRead.authenticated && (!keyFingerprint || lastRead.keyFingerprint !== keyFingerprint)) unmatchedAuthentication++
    return lastRead.value
  }
  const mismatch = (name: string): never => {
    throw new RetentionManifestMismatch(`${prefix}${name} could not be verified for retention because it does not match its manifest.`)
  }
  const authenticate = (name: string, hash?: string) => {
    if (hash !== undefined) {
      if (hash !== lastRead?.sha256) mismatch(name)
    } else if (!lastRead?.authenticated) reject(name)
  }
  if (manifest ? JSON.stringify(await read("metadata.json")) !== JSON.stringify(manifest) : remaining.has(prefix + "metadata.json")) reject("metadata.json")
  if (expectedOwner?.kind === "found" && JSON.stringify(await read(BACKUP_OWNER_FILE)) !== JSON.stringify(expectedOwner.value)) reject(BACKUP_OWNER_FILE)
  if (expectedOwner?.kind === "missing" && remaining.has(prefix + BACKUP_OWNER_FILE)) reject(BACKUP_OWNER_FILE)
  if (manifest?.Items !== undefined && (!manifest.Items || typeof manifest.Items !== "object" || Array.isArray(manifest.Items))) reject("metadata.json")
  let completeGroups: string[] | undefined
  if (manifest?.AssignedGroups !== undefined) {
    const entry = manifest.AssignedGroups as { file?: unknown; sha256?: unknown; count?: unknown } | null
    if (entry?.file !== BACKUP_ASSIGNED_GROUPS_FILE || typeof entry.sha256 !== "string") {
      mismatch(BACKUP_ASSIGNED_GROUPS_FILE)
    } else {
      const data = await read(BACKUP_ASSIGNED_GROUPS_FILE)
      authenticate(BACKUP_ASSIGNED_GROUPS_FILE, entry.sha256)
      const parsed = parseAssignedGroupsFile(data)
      if (!parsed || Object.keys(parsed.groups).length !== entry.count) return mismatch(BACKUP_ASSIGNED_GROUPS_FILE)
      completeGroups = Object.values(parsed.groups).filter(hasCompleteMembership).map(group => group.id)
    }
  }
  if (manifest?.AuditArchive !== undefined) {
    const entry = manifest.AuditArchive as { sha256?: unknown } | null
    if (typeof entry?.sha256 !== "string") return mismatch(AUDIT_ARCHIVE_FILE)
    const data = await read(AUDIT_ARCHIVE_FILE)
    authenticate(AUDIT_ARCHIVE_FILE, entry.sha256)
    try { auditArchive(data, entry) } catch { mismatch(AUDIT_ARCHIVE_FILE) }
  }
  const counts = new Map<string, number>()
  for (const [key, entry] of Object.entries(manifest?.Items ?? {})) {
    const slash = key.indexOf("/")
    const folder = key.slice(0, slash)
    const name = `${folder}/${entry?.file}`
    if (!/^[A-Za-z0-9]+$/.test(folder) || !key.slice(slash + 1) || typeof entry?.file !== "string"
      || !/^[^/\\]+\.json$/.test(entry.file) || !isSafeArchivePath(name)) reject("metadata.json")
    const path = prefix + name
    const listedETag = listing.etags.get(path)
    const receipt = progress && listedETag ? receiptIdentity([key, entry, listedETag]) : undefined
    if (receipt && progress?.files[name] === receipt) {
      if (!remaining.delete(path)) reject(name)
      blobs.set(path, listedETag!)
    } else {
      const beforeRead = unmatchedAuthentication
      const value = await read(name) as Item
      if (Array.isArray(value) || value.id !== key.slice(slash + 1)) mismatch(name)
      if (entry.hash !== undefined && snapshotHash(value) !== entry.hash) mismatch(name)
      if (entry.sha256 !== undefined || entry.hash === undefined) authenticate(name, entry.sha256)
      if (progress && receipt && beforeRead === unmatchedAuthentication && lastRead?.etag === listedETag) progress.files[name] = receipt
    }
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  if (manifest) {
    const indexes = largeIndexes(manifest)
    for (const [folder, index] of Object.entries(indexes)) counts.set(folder, (counts.get(folder) ?? 0) + index.count)
    const relations = new Map<string, string[]>()
    if (progress) for (const path of remaining) {
      const parts = path.slice(prefix.length).split("/")
      if (parts[0] !== "_relations" || parts.length !== 5) continue
      const group = `${parts[1]}/${parts[2]}`
      const paths = relations.get(group)
      if (paths) paths.push(path)
      else relations.set(group, [path])
    }
    const objectPaths = (folder: string, entry: LargeEntry) =>
      [prefix + `${folder}/${entry.file}`, ...(relations.get(`${folder}/${entry.id}`) ?? [])].sort()
    const receiptFor = (entry: LargeEntry, paths: string[]) =>
      paths.every(path => listing.etags.has(path)) ? receiptIdentity([entry, paths.map(path => [path, listing.etags.get(path)])]) : undefined
    let beforeObject = 0
    // Existing archive validation walks every object and relationship and checks its fingerprint.
    try {
      for await (const _file of largeFiles({ LargeItems: indexes, LargeIndexHashes: manifest.LargeIndexHashes }, read, undefined, (name, hash) => {
        if (name.startsWith("_index/") || hash !== undefined) authenticate(name, hash)
      }, progress && {
        reuse(folder, entry) {
          beforeObject = unmatchedAuthentication
          const paths = objectPaths(folder, entry)
          const receipt = receiptFor(entry, paths)
          if (!receipt || progress.files[`large:${folder}/${entry.id}`] !== receipt) return false
          for (const path of paths) {
            if (!remaining.delete(path)) reject(path.slice(prefix.length))
            blobs.set(path, listing.etags.get(path)!)
          }
          return true
        },
        verified(folder, entry) {
          if (beforeObject !== unmatchedAuthentication) return
          const paths = objectPaths(folder, entry)
          const receipt = receiptFor(entry, paths)
          if (receipt && paths.every(path => blobs.get(path) === listing.etags.get(path))) {
            progress.files[`large:${folder}/${entry.id}`] = receipt
          }
        },
      })) { /* Drain to check all references, including the last relationship fingerprint. */ }
    } catch (error) {
      if (error instanceof BackupFingerprintMismatch) throw new RetentionManifestMismatch(`${prefix} could not be verified for retention because it does not match its manifest.`, { cause: error })
      throw error
    }
  }
  for (const path of remaining) {
    const name = path.slice(prefix.length)
    const value = await read(name)
    if (name === COPY_HOLD || name === COPY_READY) {
      if (!matchesStagingRecord(value, prefix.slice(0, -1), manifest?.TenantId, manifest?.RunId)) reject(name)
    } else if (name === BACKUP_OWNER_FILE || name === BACKUP_RUN_RECORD_FILE) {
      if (Array.isArray(value)) reject(name)
    } else if (name === AUDIT_ARCHIVE_FILE && manifest?.AuditArchiveWarning === true) {
      // A write without an answer left a file the manifest never named. The backup itself does not need it.
      // Anything but an archive of this app was put there by somebody else and is never deleted.
      try { auditArchive(value, (value as { window?: unknown } | null)?.window) } catch { reject(name) }
    } else {
      authenticate(name)
      if (name === BACKUP_ASSIGNED_GROUPS_FILE) continue
      const [folder, file, ...rest] = name.split("/")
      if (folder && file && !rest.length && folder !== "_index" && folder !== "_relations") counts.set(folder, (counts.get(folder) ?? 0) + 1)
    }
  }
  if (manifest?.ItemCounts !== undefined) {
    const itemCounts = manifest.ItemCounts
    if (!itemCounts || typeof itemCounts !== "object" || Array.isArray(itemCounts)) reject("metadata.json counts")
    const verifiedPolicies = [...counts.entries()].reduce(
      (sum, [folder, count]) => (typeForFolder(folder) && !backupTypeUse(typeForFolder(folder)!).policyCount ? sum : sum + count),
      0,
    )
    for (const [folder, count] of Object.entries(itemCounts as Record<string, unknown>)) {
      if (folder === "TotalPolicies") {
        if (count !== verifiedPolicies) reject("metadata.json counts")
      } else if (count !== (counts.get(folder) ?? 0)) {
        reject("metadata.json counts")
      }
    }
  }
  if (Array.isArray(manifest?.Outcomes)) for (const outcome of manifest.Outcomes) {
    if (!outcome || typeof outcome.Folder !== "string" || (outcome.Saved !== undefined && outcome.Saved !== (counts.get(outcome.Folder) ?? 0))) reject("metadata.json outcomes")
  }
  if (progress && listedIdentity && unmatchedAuthentication === 0 && [...blobs].every(([name, etag]) => listing.etags.get(name) === etag)) {
    progress.complete = { identity: listedIdentity, counts: [...counts], completeGroups }
    progress.files = {}
  }
  return { blobs, listing, counts, completeGroups, staging }
}
