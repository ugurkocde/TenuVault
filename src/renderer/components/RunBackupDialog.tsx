import { useTenantAccess } from "@desktop/lib/tenant-access"
import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { DEFAULT_SELECTION, type ServiceSelection } from "../../shared/services/modules"
import { useEffect, useState } from "react"
import { Loader2, Play } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { includedTypes, normalizeScope, type BackupScope } from "../../shared/intune/scope"
import { bridge } from "../lib/bridge"
import { BackupScopePicker } from "./BackupScopePicker"
import type { BackupScopeSetting } from "../../shared/ipc"

export interface BackupTarget {
  name: string
  credentials: { tenantId: string; appId: string; clientSecret?: string }
  storageAccountName: string
}

interface RunBackupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  tenant: BackupTarget | null
  /** Items per type in the tenant's latest backup, when known. */
  counts?: Record<string, number>
  /** Types the latest backup left out. */
  uncounted?: string[]
  onStarted: (jobId: string, status?: string) => void
}

const same = (a: BackupScope, b: BackupScope) => normalizeScope(a).excluded.join() === normalizeScope(b).excluded.join()

/** Asks what to back up, starting from the tenant's saved choice, then starts the backup. */
export function RunBackupDialog({ open, onOpenChange, tenant, counts, uncounted, onStarted }: RunBackupDialogProps) {
  const ui = useUiText()
  const [selection, setSelection] = useState<ServiceSelection>(DEFAULT_SELECTION)
  const [readerCoverage, setReaderCoverage] = useState<BackupScopeSetting["readerCoverage"]>()
  const [scopeVersion, setScopeVersion] = useState<string>()
  const [scope, setScope] = useState<BackupScope | null>(null)
  const [saved, setSaved] = useState<BackupScope | null>(null)
  const [remember, setRemember] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState("")
  const [loadError, setLoadError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const tenantId = tenant?.credentials.tenantId
  const { reason } = useTenantAccess(tenantId)

  useEffect(() => {
    if (!open || !tenantId) return
    // A read that finishes after the dialog closed or moved to another tenant is ignored.
    let current = true
    setScope(null)
    setSaved(null)
    setRemember(false)
    setError("")
    setLoadError("")
    bridge.backups.scope(tenantId).then((setting) => {
      if (!current) return
      setSelection(setting.selection ?? DEFAULT_SELECTION)
      setReaderCoverage(setting.readerCoverage)
      setScopeVersion(setting.scopeVersion)
      setScope(setting.scope)
      setSaved(setting.scope)
    }, (failure: unknown) => {
      if (current) setLoadError(failure instanceof Error ? failure.message : String(failure))
    })
    return () => {
      current = false
    }
  }, [open, tenantId, attempt])

  const start = async () => {
    if (!tenant || !scope) return
    setStarting(true)
    setError("")
    try {
      if (remember && !reason("config.edit")) {
        const setting = await bridge.backups.setScope(tenant.credentials.tenantId, scope, scopeVersion)
        setScopeVersion(setting.scopeVersion)
      }
      const response = await fetch("/api/backup/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, scope }),
      })
      const data = (await response.json()) as { jobId?: string; status?: string; error?: string }
      if (!response.ok || !data.jobId) throw new Error(data.error ?? ui("common.theBackupCouldNotStart"))
      onOpenChange(false)
      onStarted(data.jobId, data.status)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setStarting(false)
    }
  }

  const empty = scope !== null && includedTypes(scope, selection).length === 0
  const changed = scope !== null && saved !== null && !same(scope, saved)

  return (
    <Dialog open={open} onOpenChange={(next) => !starting && onOpenChange(next)}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{ui("runBackupDialog.backUpTenant", { tenant: tenant?.name ?? "" })}</DialogTitle>
          <DialogDescription>{ui("runBackupDialog.chooseWhatThisBackupCovers")}</DialogDescription>
        </DialogHeader>

        {scope ? (
          <BackupScopePicker tenantId={tenantId} readerCoverage={readerCoverage} selection={selection} value={scope} onChange={setScope} counts={counts} uncounted={uncounted} disabled={starting} />
        ) : loadError ? (
          <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
            <p className="min-w-0 flex-1">{ui("runBackupDialog.thisTenantsBackupSettingsCould", { error: uiKnown(loadError) })}</p>
            <Button variant="outline" size="sm" onClick={() => setAttempt((count) => count + 1)}>
              {ui("common.tryAgain")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2 py-8 text-sm text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" /> {ui("runBackupDialog.loadingThisTenantsBackupSettings")}
          </div>
        )}

        {changed && (
          <label className="flex items-center gap-3 text-sm text-gray-700">
            <input type="checkbox" className="h-4 w-4" checked={remember} title={reason("config.edit")} disabled={!!reason("config.edit") || starting} onChange={(event) => setRemember(event.target.checked)} />
            {ui("runBackupDialog.alsoUseThisForAutomatic", { tenant: tenant?.name ?? "" })}
          </label>
        )}

        {error && <p className="rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">{uiKnown(error)}</p>}

        <div className="flex justify-end gap-3">
          <Button variant="outline" disabled={starting} onClick={() => onOpenChange(false)}>
            {ui("common.cancel")}
          </Button>
          <Button className="bg-coral-600 text-white hover:bg-coral-700" title={reason("backup.run")} disabled={!!reason("backup.run") || !scope || empty || starting} onClick={() => void start()}>
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {ui("common.startBackup")}
          </Button>
        </div>
        {empty && <p className="text-right text-xs text-red-600">{ui("common.chooseAtLeastOneType")}</p>}
      </DialogContent>
    </Dialog>
  )
}
