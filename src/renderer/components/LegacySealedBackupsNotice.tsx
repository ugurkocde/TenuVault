import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { Loader2, Upload } from "lucide-react"
import { Button } from "~/components/ui/button"
import { announceBackupSettings } from "../lib/local-inventory"
import { NoticeCard } from "./NoticeCard"
import { RecoveryKeyImport } from "./RecoveryKeyImport"

interface LegacySealedBackupsNoticeProps {
  /** Backups in the Azure storage account that an earlier version encrypted and no key on this device opens (the backup list's `sealed`). */
  count: number
  /** Lists the backups again after a key import; resolves when the new list arrived. */
  onImported: () => Promise<void>
}

/**
 * Advisory only: new Azure backups are plain JSON and every other backup stays usable. Shown when
 * the tenant's Azure storage holds backups an earlier TenuVault version encrypted with a device key
 * this device does not have. Importing that device's recovery key opens them.
 */
export function LegacySealedBackupsNotice({ count, onImported }: LegacySealedBackupsNoticeProps) {
  const ui = useUiText()
  const [importing, setImporting] = useState(false)
  // An import is running, or the list is read again after one.
  const [pending, setPending] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState("")
  // Set when the list after an import still has such backups; cleared once none are left.
  const [checked, setChecked] = useState(false)
  useEffect(() => {
    if (count <= 0) setChecked(false)
  }, [count])

  if (count <= 0) return null
  const several = count !== 1

  return (
    <NoticeCard
      className="mb-4"
      summary={several ? ui("legacySealedBackupsNotice.totalOlderAzureBackupsNeed", { total: count }) : ui("legacySealedBackupsNotice.anOlderAzureBackupNeeds")}
      details={
        <p>
          {several
            ? ui("legacySealedBackupsNotice.theseBackupsWereEncryptedBy")
            : ui("legacySealedBackupsNotice.thisBackupWasEncryptedBy")}
        </p>
      }
      action={
        <Button type="button" variant="outline" size="sm" className="bg-white" disabled={pending || refreshing} onClick={() => setImporting((value) => !value)}>
          <Upload className="mr-2 h-4 w-4" /> {ui("common.importRecoveryKey")}
        </Button>
      }
    >
      {importing && (
        <RecoveryKeyImport
          onImported={(next) => {
            setImporting(false)
            setError("")
            announceBackupSettings(next)
            setRefreshing(true)
            void onImported().finally(() => {
              setRefreshing(false)
              setChecked(true)
            })
          }}
          onError={setError}
          onBusyChange={setPending}
        />
      )}
      {refreshing && (
        <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> {ui("common.checkingTheBackupsAgain")}</p>
      )}
      {checked && !refreshing && <p className="text-red-700">{several
        ? ui("legacySealedBackupsNotice.thisDeviceStillCannotOpenTotal", { total: count })
        : ui("legacySealedBackupsNotice.thisDeviceStillCannotOpen")}</p>}
      {error && <p className="text-red-700">{uiKnown(error)}</p>}
    </NoticeCard>
  )
}
