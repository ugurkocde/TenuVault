import type { BackupSummary } from "~/components/backup/types"

/** The main process rechecks ownership, inventory and completion before reading the backup. */
export function documentSource(backup: BackupSummary) {
  return backup.owned === true && !backup.failedItemsOnly && !backup.error &&
    /^(success|succeeded|completed|completedwithwarnings)$/i.test(backup.status)
}
