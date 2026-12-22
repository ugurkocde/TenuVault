import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { Loader2, Upload } from "lucide-react"
import { Button } from "~/components/ui/button"
import { DAMAGED_BACKUP_FILES_URL } from "../../shared/damaged-files"
import type { BackupSettings } from "../../shared/ipc"
import { bridge } from "../lib/bridge"
import { announceBackupSettings } from "../lib/local-inventory"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { RecoveryKeyImport } from "./RecoveryKeyImport"

interface UnreadableBackupsNoticeProps {
  settings: BackupSettings | null
  /** A tenant the parent cares about has backups in the folder this device cannot read; see useLocalInventoryProblems. */
  affected: boolean
  /** The folder is being checked again, for example after one of the notice's actions. */
  checking: boolean
  onRetry?: () => void
  onChange: (settings: BackupSettings) => void
}

/**
 * Shown when the local folder holds backups this device cannot read, such as a folder written by
 * another installation with a different recovery key, or damaged files. Other backups stay usable
 * and new backups are saved, but nothing in the folder is deleted until the admin imports that
 * recovery key or keeps this device's backups in another folder; the notice offers both.
 */
export function UnreadableBackupsNotice({ settings, affected, checking, onChange, onRetry }: UnreadableBackupsNoticeProps) {
  const ui = useUiText()
  const [importing, setImporting] = useState(false)
  // One folder change or key import at a time: a slower answer must not replace a newer one.
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  // Shown when the check after an action still finds unreadable backups.
  const [stillUnreadable, setStillUnreadable] = useState("")

  useEffect(() => {
    if (affected) return
    setStillUnreadable("")
    setError("")
  }, [affected])

  if (!settings || !affected) return null

  const update = (next: BackupSettings, message: string) => {
    setError("")
    setStillUnreadable(message)
    onChange(next)
    announceBackupSettings(next)
  }
  const chooseFolder = async () => {
    setPending(true)
    try {
      const next = await bridge.backups.chooseFolder()
      // A cancelled picker keeps the folder; there is nothing new to report.
      if (next.localFolder === settings.localFolder) return onChange(next)
      update(next, ui("unreadableBackupsNotice.theFolderYouChoseAlso"))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPending(false)
    }
  }

  return (
    <NoticeCard
      summary={ui("unreadableBackupsNotice.thisFolderHasBackupsThis")}
      revealDetails={!!onRetry}
      details={
        <p>
          <UiText id="unreadableBackupsNotice.someBackupsInFolderWere" values={{ folder: settings.localFolder }} components={{ span: <span className="break-all font-mono text-xs" /> }} />
          <button type="button" className="ml-2 underline" disabled={checking || pending} onClick={() => void chooseFolder()}>{ui("unreadableBackupsNotice.chooseAnotherFolder")}</button>
          {onRetry && <button type="button" className="ml-2 underline" disabled={checking || pending} onClick={onRetry}>{ui("common.retry")}</button>}
          <a href={DAMAGED_BACKUP_FILES_URL} className={`ml-2 ${noticeActionClass}`}
            onClick={(event) => { event.preventDefault(); void bridge.app.openExternal(DAMAGED_BACKUP_FILES_URL) }}>{ui("common.learnMore")}</a>
        </p>
      }
      action={<Button type="button" variant="outline" size="sm" className="bg-white" disabled={checking || pending} onClick={() => setImporting((value) => !value)}>
        <Upload className="mr-2 h-4 w-4" /> {ui("common.importRecoveryKey")}
      </Button>}
    >
      {importing && (
        <RecoveryKeyImport
          onImported={(next) => {
            setImporting(false)
            update(next, ui("unreadableBackupsNotice.thisDeviceStillCannotRead"))
          }}
          onError={setError}
          onBusyChange={setPending}
        />
      )}
      {checking && (
        <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> {ui("unreadableBackupsNotice.checkingTheBackupsInThe")}</p>
      )}
      {!checking && stillUnreadable && <p className="text-red-700">{stillUnreadable}</p>}
      {error && <p className="text-red-700">{uiKnown(error)}</p>}
    </NoticeCard>
  )
}
