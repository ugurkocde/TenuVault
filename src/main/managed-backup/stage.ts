import { createHash } from "node:crypto"
import JSZip from "jszip"
import type { CopyIntent } from "../backup/engine"
import { BACKUP_ASSIGNED_GROUPS_FILE, MAX_BACKUP_ARCHIVE_BYTES, MAX_BACKUP_ARCHIVE_FILES, MAX_BACKUP_ARCHIVE_TOTAL_BYTES } from "../../shared/constants"

import { AUDIT_ARCHIVE_FILE } from "../../shared/intune/audit-archive"
import { exportLargeArchive, exportMixedArchive } from "../backup/large-archive"
import type { CopyQueue } from "./copies"

// Bind the destination and key to the policy snapshot taken at the start of this run.
export function stageCopy(queue: CopyQueue, tenant: string, account: string, destination: string, key: Buffer): (run: Omit<CopyIntent, "auth"> & { read(path: string): Promise<Buffer> }) => Promise<void> {
  return async ({ tenantId, storageAccountName, backupId, manifest, read, companion }) => {
    if (tenantId.toLowerCase() !== tenant.toLowerCase() || storageAccountName !== account) throw new Error("Unexpected primary")
    const metadata = JSON.parse(manifest)
    if (metadata.BackupFolder !== backupId || metadata.TenantId !== tenant.toLowerCase()) throw new Error("Unexpected manifest")
    if (companion || metadata.LargeItems) {
      const json = async (path: string) => JSON.parse((await read(path)).toString("utf8"))
      const stream = companion
        ? exportMixedArchive(tenant, backupId, metadata, metadata.CompanionBackup, JSON.parse(companion), json, read, "secondary")
        : exportLargeArchive(tenant, backupId, metadata, path => json(backupId + "/" + path), "secondary")
      await queue.enqueueLarge(destination, tenant, backupId, stream, key)
      return
    }
    const zip = new JSZip()
    let bytes = 0, count = 0
    function add(name: string, body: Buffer) {
      bytes += body.length
      if (++count > MAX_BACKUP_ARCHIVE_FILES || body.length > MAX_BACKUP_ARCHIVE_BYTES || bytes > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) throw new Error("Secondary archive exceeds limits")
      zip.file(name, body, { createFolders: false, date: new Date(2000, 0, 1) })
    }
    const addVerified = async (path: string, digest: string) => {
      const data = await read(backupId + "/" + path)
      if (createHash("sha256").update(data).digest("hex") !== digest) throw new Error("Backup changed before staging")
      add(path, data)
    }
    add("metadata.json", Buffer.from(manifest))
    add("tenuvault-manifest.json", Buffer.from(JSON.stringify({ version: 1, sourceTenantId: tenant.toLowerCase(), backupId })))
    for (const [identity, item] of Object.entries<{ file: string; sha256: string }>(metadata.Items)) {
      await addVerified(identity.split("/")[0] + "/" + item.file, item.sha256)
    }
    if (metadata.AssignedGroups) await addVerified(BACKUP_ASSIGNED_GROUPS_FILE, metadata.AssignedGroups.sha256)
    if (metadata.AuditArchive) await addVerified(AUDIT_ARCHIVE_FILE, metadata.AuditArchive.sha256)
    await queue.enqueue(destination, tenant, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), key)
  }
}
