import { COPY_HOLD, COPY_READY } from "../../shared/constants"
import { isBackupName } from "../../shared/intune/backup-names"
import type { BlobWriter } from "./blob-writer"
import type { CopyIntent } from "./engine"

export type StagingHold = Pick<CopyIntent, "tenantId" | "jobId" | "storageAccountName" | "auth"> & { folders: string[] }

export function stagingHold(intent: CopyIntent): StagingHold {
  const { tenantId, jobId, storageAccountName, auth, backupId, companion } = intent
  const folders = companion ? [backupId, JSON.parse(companion).BackupFolder] : [backupId]
  if (!folders.every(isBackupName)) throw new Error("Invalid backup identity")
  return { tenantId, jobId, storageAccountName, auth, folders }
}

export function matchesStagingRecord(value: unknown, folder: string, tenant: unknown, job: unknown) {
  const record = value as Record<string, unknown> | null
  return typeof tenant === "string" && typeof job === "string" && record?.BackupFolder === folder &&
    record.TenantId === tenant && record.RunId === job && Object.keys(record).length === 3
}

export async function writeStagingRecord(writer: Pick<BlobWriter, "put" | "readJson">, hold: StagingHold, file: typeof COPY_HOLD | typeof COPY_READY) {
  for (const folder of hold.folders) {
    const path = folder + "/" + file
    const matches = (entry: unknown) => matchesStagingRecord(entry, folder, hold.tenantId, hold.jobId)
    if (file === COPY_READY && !matches(await writer.readJson(folder + "/" + COPY_HOLD))) throw new Error("Invalid backup identity")
    const body = JSON.stringify({ BackupFolder: folder, TenantId: hold.tenantId, RunId: hold.jobId })
    try { await writer.put(path, body, undefined, true) }
    catch (error) {
      // The write may already have landed before a restart. Never accept another run's record.
      if (!matches(await writer.readJson(path))) throw error
    }
  }
}
