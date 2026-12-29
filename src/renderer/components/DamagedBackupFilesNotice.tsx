import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { Download, FolderOpen, Loader2, Upload } from "lucide-react"
import { Link } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { DAMAGED_BACKUP_FILES_URL, DAMAGE_KINDS, type DamageKind, type DamagedFileKinds } from "../../shared/damaged-files"
import type { RefreshOutcome } from "../lib/backup-list"
import { bridge } from "../lib/bridge"
import { announceBackupSettings } from "../lib/local-inventory"
import { settingsHref } from "../lib/settings-section"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { RecoveryKeyImport } from "./RecoveryKeyImport"

interface DamagedBackupFilesNoticeProps {
  /** Files in the tenant's local backup folder that could not be read (the backup list's `damagedFiles`). */
  count: number
  /** The same files by why they cannot be used; null when the list did not say. */
  kinds: DamagedFileKinds | null
  /** The first encrypted file names on disk, listed when the reasons are not known. */
  names: string[]
  /** Backups in the list that are marked Unavailable. */
  unavailable: number
  /** The tenant, so Open backup folder shows its own folder. */
  tenantId?: string
  /** The user selected Review files from a completed backup. */
  revealDetails?: boolean
  /** Lists the backups again after a key import; resolves with how that went. */
  onImported: () => Promise<RefreshOutcome>
  /** A request for the list shown is running (the backup list's `loading`). */
  listLoading?: boolean
  /** Why the last request for the list failed, empty when it succeeded (the backup list's `error`). */
  listError?: string
}

/** The kinds when they describe every one of the count files; null when the reasons are not known. */
export function knownKinds(count: number, kinds: DamagedFileKinds | null): DamagedFileKinds | null {
  if (!kinds) return null
  const total = DAMAGE_KINDS.reduce((sum, kind) => sum + kinds.counts[kind], 0)
  return total > 0 && total === count ? kinds : null
}

/** The first paragraph of the notice: what is wrong with the files and what to do. Kinds are null when the reasons are not known. */
export function damagedFilesBody(count: number, kinds: DamagedFileKinds | null): string {
  const present = kinds ? DAMAGE_KINDS.filter((kind) => kinds.counts[kind] > 0) : []
  if (present.length > 1) {
    return kinds!.counts.key > 0
      ? uiText("damagedBackupFilesNotice.tenuvaultCannotReadCountFilesInThisTenants", { count })
      : uiText("damagedBackupFilesNotice.tenuvaultCannotReadCountFilesInThisTenantsBackup", { count })
  }
  switch (present[0]) {
    case "key":
      return uiText("damagedBackupFilesNotice.tenuvaultCannotReadCountFilesInThis", { count })
    case "os":
      return kinds!.codes.length
        ? uiText("damagedBackupFilesNotice.tenuvaultCannotOpenCountFiles", { count, codes: kinds!.codes.join(", ") })
        : uiText("damagedBackupFilesNotice.tenuvaultCannotOpenCountFilesIn", { count })
    case "duplicate":
      return uiText("damagedBackupFilesNotice.countFilesInThisTenants", { count })
    case "damaged":
      return uiText("damagedBackupFilesNotice.tenuvaultCannotReadCountFiles", { count })
    default:
      return uiText("damagedBackupFilesNotice.tenuvaultCannotReadCountFilesIn", { count })
  }
}

/** The second paragraph: what still works, and the backups marked Unavailable. */
export function damagedFilesImpact(unavailable: number): string {
  const saved = uiText("damagedBackupFilesNotice.newBackupsAreStillSaved")
  if (unavailable <= 0) return saved
  return `${uiText("damagedBackupFilesNotice.countBackupsInThisList", { count: unavailable })} ${saved}`
}

/** One line per kind in the file list when the files are damaged for different reasons. */
function kindLabel(kind: DamageKind, count: number, codes: string[]): string {
  switch (kind) {
    case "key":
      return uiText("damagedBackupFilesNotice.countMadeWithAnotherKey", { count })
    case "os":
      return codes.length ? uiText("damagedBackupFilesNotice.countCouldNotBeOpenedCodes", { count, codes: codes.join(", ") }) : uiText("damagedBackupFilesNotice.countCouldNotBeOpened", { count })
    case "duplicate":
      return uiText("damagedBackupFilesNotice.countHoldTheSameBackup", { count })
    default:
      return uiText("damagedBackupFilesNotice.countDamagedOrIncomplete", { count })
  }
}

function FileNames({ names, more }: { names: string[]; more: number }) {
  const ui = useUiText()
  return (
    <>
      {names.length > 0 && (
        <ul className="font-mono text-xs break-all">
          {names.map((name) => <li key={name}>{name}</li>)}
        </ul>
      )}
      {more > 0 && <p className="text-xs">{ui("damagedBackupFilesNotice.andCountMore", { count: more })}</p>}
    </>
  )
}

/**
 * Advisory only: shown above the Backup Timeline when files in the tenant's local backup folder
 * cannot be read, so some backups may be missing from the list or unavailable. Says why by the
 * kind of damage the store found, and offers what can fix it: a recovery key import when files
 * may have been made with another key, the tenant's folder, and the file names behind a disclosure.
 */
export function DamagedBackupFilesNotice({ count, kinds, names, unavailable, tenantId, revealDetails, onImported, listLoading = false, listError = "" }: DamagedBackupFilesNoticeProps) {
  const ui = useUiText()
  const [importing, setImporting] = useState(false)
  // An import is running, or the list is read again after one.
  const [pending, setPending] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState("")
  const [openError, setOpenError] = useState("")
  const { reason } = useTenantAccess(tenantId)
  const [exporting, setExporting] = useState(false)
  const [exportStatus, setExportStatus] = useState("")
  useEffect(() => { setExportStatus("") }, [count, listLoading])
  // How the list read after an import went: "checked" once a current list arrived, "failed" when it
  // did not. Only a current list can say how many files still cannot be read.
  const [check, setCheck] = useState<"" | "checked" | "failed">("")
  const known = knownKinds(count, kinds)
  // Files a recovery key may open. When the reasons are not known, any of them may.
  const keyFiles = known ? known.counts.key : count
  useEffect(() => {
    if (!(count > 0) || keyFiles <= 0) setCheck("")
  }, [count, keyFiles])
  // Whether the list as of this render still has files a key may open. A check that ends after the
  // damage was resolved says nothing about damage found later, so it is dropped.
  const keyDamage = useRef(false)
  keyDamage.current = count > 0 && keyFiles > 0
  const endCheck = (result: "checked" | "failed") => setCheck(keyDamage.current ? result : "")
  // The list request as of this render, for the end of an import's refresh.
  const list = useRef({ loading: listLoading, error: listError })
  list.current = { loading: listLoading, error: listError }
  // Set when the import's refresh was replaced by a newer request that is still running: the check
  // then ends with that request.
  const waitingForList = useRef(false)
  const wasLoading = useRef(listLoading)
  useEffect(() => {
    const finished = wasLoading.current && !listLoading
    wasLoading.current = listLoading
    if (!finished) return
    if (waitingForList.current) {
      waitingForList.current = false
      setRefreshing(false)
      endCheck(listError ? "failed" : "checked")
      return
    }
    // A later request that succeeded, such as the timeline's Refresh, did check the backups again.
    if (!listError) setCheck((current) => (current === "failed" ? "" : current))
  }, [listLoading, listError])

  if (!(count > 0)) return null
  const present = known ? DAMAGE_KINDS.filter((kind) => known.counts[kind] > 0) : []

  const openFolder = async () => {
    setOpenError("")
    try {
      await bridge.backups.openFolder(tenantId)
    } catch (caught) {
      setOpenError(caught instanceof Error ? caught.message : String(caught))
    }
  }

  const exportFiles = async () => {
    if (!tenantId || exporting) return
    setExporting(true)
    setExportStatus("")
    setError("")
    try {
      const report = await bridge.backups.exportDamagedFiles(tenantId)
      if (report.saved) setExportStatus(ui("damagedBackupFilesNotice.savedAListOfCount", { count: report.count }))
      else if (!report.count) setExportStatus(ui("damagedBackupFilesNotice.noUnreadableFilesWereFound"))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : ui("damagedBackupFilesNotice.theFileListCouldNot"))
    } finally {
      setExporting(false)
    }
  }

  return (
    <NoticeCard
      className="mb-4"
      revealDetails={revealDetails}
      tone={known && keyFiles === count ? "neutral" : "error"}
      summary={ui("damagedBackupFilesNotice.countBackupFilesNeedAttention", { count })}
      action={keyFiles > 0
        ? <Button type="button" variant="outline" size="sm" className="bg-white" title={reason("recovery.key")} disabled={!!reason("recovery.key") || pending || refreshing || exporting} onClick={() => setImporting(value => !value)}>
            <Upload className="mr-2 h-4 w-4" /> {ui("common.importRecoveryKey")}
          </Button>
        : <Button type="button" variant="outline" size="sm" className="bg-white" title={reason("raw.export")} disabled={!!reason("raw.export")} onClick={() => void openFolder()}>
            <FolderOpen className="mr-2 h-4 w-4" /> {ui("damagedBackupFilesNotice.openBackupFolder")}
          </Button>}
      details={<>
        <p>{damagedFilesBody(count, known)}</p>
        <p>{damagedFilesImpact(unavailable)}</p>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            {tenantId && <button type="button" className={`inline-flex items-center gap-1 ${noticeActionClass}`}
              title={reason("raw.export")} disabled={!!reason("raw.export") || pending || refreshing || exporting || listLoading || Boolean(listError)} onClick={() => void exportFiles()}>
              {exporting ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
              {exporting ? ui("damagedBackupFilesNotice.preparingList") : ui("damagedBackupFilesNotice.saveFullFileListCsv")}
            </button>}
            {keyFiles > 0 && <button type="button" className={noticeActionClass} title={reason("raw.export")} disabled={!!reason("raw.export")} onClick={() => void openFolder()}>{ui("damagedBackupFilesNotice.openBackupFolder")}</button>}
          </div>
          <p><UiText id="damagedBackupFilesNotice.toStartInAnEmpty" components={{ a: <Link className={noticeActionClass} to={settingsHref("storage")} /> }} /></p>
          <p>
            <UiText id="damagedBackupFilesNotice.keepACopyOfThe" components={{ a: <a href={DAMAGED_BACKUP_FILES_URL} className={noticeActionClass}
              onClick={(event) => { event.preventDefault(); void bridge.app.openExternal(DAMAGED_BACKUP_FILES_URL) }} /> }} />
          </p>
          <p>{ui("damagedBackupFilesNotice.oneBackupCanContainMany")}</p>
          <div className="max-h-40 space-y-2 overflow-auto rounded-xl bg-white p-3">
            {known && present.length > 1
              ? present.map((kind) => (
                <div key={kind} className="space-y-1">
                  <p className="font-medium">{kindLabel(kind, known.counts[kind], known.codes)}</p>
                  <FileNames names={known.names[kind]} more={known.counts[kind] - known.names[kind].length} />
                </div>
              ))
              : <FileNames names={known && present[0] ? known.names[present[0]] : names} more={count - (known && present[0] ? known.names[present[0]] : names).length} />}
          </div>
        </div>
      </>}
    >
      {exportStatus && <p role="status" className="text-xs">{exportStatus}</p>}
      {importing && keyFiles > 0 && (
        <RecoveryKeyImport
          onImported={(next) => {
            setImporting(false)
            setError("")
            setCheck("")
            announceBackupSettings(next)
            setRefreshing(true)
            // The card is keyed by tenant and storage, so a refresh that ends after a switch only
            // updates the card it was started from, which is gone by then.
            void onImported().then((outcome) => {
              if (outcome === "superseded") {
                // A newer request for the same list replaced this one; its answer is the check.
                if (list.current.loading) {
                  waitingForList.current = true
                  return
                }
                endCheck(list.current.error ? "failed" : "checked")
              } else {
                endCheck(outcome === "updated" ? "checked" : "failed")
              }
              setRefreshing(false)
            }, () => {
              endCheck("failed")
              setRefreshing(false)
            })
          }}
          onError={setError}
          onBusyChange={setPending}
        />
      )}
      {refreshing && (
        <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> {ui("common.checkingTheBackupsAgain")}</p>
      )}
      {check === "checked" && !refreshing && keyFiles > 0 && (
        <p className="text-red-700">
          {keyFiles === 1
            ? ui("damagedBackupFilesNotice.thisDeviceStillCannotRead")
            : ui("damagedBackupFilesNotice.thisDeviceStillCannotReadCount", { count: keyFiles })}
        </p>
      )}
      {check === "failed" && !refreshing && <p className="text-red-700">{ui("damagedBackupFilesNotice.theBackupsCouldNotBe")}</p>}
      {error && <p className="text-red-700">{uiKnown(error)}</p>}
      {openError && <p className="text-red-700">{uiKnown(openError)}</p>}
    </NoticeCard>
  )
}
