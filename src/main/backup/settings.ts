import type { BackupSettings } from "../../shared/ipc"
import type { BackupKeys } from "./keys"
import { localBackupsExist } from "../storage/local-blob-store"

export async function readBackupSettings(localFolder: string, keys: BackupKeys): Promise<BackupSettings> {
  const keyFingerprint = keys.fingerprint()
  return {
    localFolder, keyFingerprint,
    recoveryExported: keys.recoveryExportRecorded() === true,
    hasLocalBackups: await localBackupsExist(localFolder),
  }
}
