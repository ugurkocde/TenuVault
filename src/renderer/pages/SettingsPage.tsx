import { useTenantAccess } from "@desktop/lib/tenant-access"
import { LanguageSetting } from "../components/LanguageSetting"
import { type UiKey, UiText, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { AzureSettingsSync } from "../components/AzureSettingsSync"
import { SharedAdministration } from "../components/SharedAdministration"
import { SecondaryCopies } from "../components/SecondaryCopies"
import { CLOUD_BACKUP_GUIDE_URL } from "../../shared/cloud-backup"
import { TenantConnectionSettings } from "../components/TenantConnectionSettings"
import { isTenuVaultApp } from "../../shared/tenant-connection"
import { IdentityRestoreSafety } from "../components/IdentityRestoreSafety"
import type { WriteRecord } from "../../main/storage/restore-journal"
import { useSidebarDensity, setSidebarDensity, type SidebarDensity } from "../lib/sidebar-density"
import { getAppearance, setAppearance, type Appearance } from "../lib/appearance"
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Link, useLocation, useSearchParams } from "react-router-dom"
import { ArrowLeftRight, Bell, Download, FolderOpen, HardDrive, Info, KeyRound, Loader2, Lock, MonitorCog, Network, Palette, RefreshCw, Save, ShieldCheck, Siren, SunMoon, Upload, type LucideIcon } from "lucide-react"
import { cn } from "~/lib/utils"
import { useTenantOperations, useTenants, type Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { Dialog, DialogAnimationProvider, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { storageLabel } from "~/lib/storage-label"
import type { AppInfo, AppPreferences, BackgroundLaunchStatus, ProxyCredentialSummary, SignedInAccount } from "../../shared/ipc"
import { LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { RETENTION_TIER_LIMITS, validRetentionTier } from "../../shared/backup-retention"
import { retentionTierSummary } from "../lib/retention-text"
import { allows, COMMUNITY_RETENTION_DAYS, effectiveRetentionDays, type Feature } from "../../shared/plans"
import { isGuid } from "../../shared/security"
import { restoreAdminCenter } from "../../shared/services/presentation"
import { LicenseAgreementLink } from "../components/LicenseAgreementDialog"
import { StorageChooser, type StorageChooserDraft } from "../components/StorageChooser"
import { UnreadableBackupsNotice } from "../components/UnreadableBackupsNotice"
import { RecoveryKeyImport } from "../components/RecoveryKeyImport"
import { RecoveryKeyNotice } from "../components/RecoveryKeyNotice"
import { bridge } from "../lib/bridge"
import { localTenantIds, useBackupSettings, useLocalInventoryProblems } from "../lib/local-inventory"
import { changeTenantStorage, savedAzureStorage, localSwitchConfirmation, type StorageChoice } from "../lib/storage"
import { toast } from "../lib/toast"
import { tenantPlan, useLicense } from "../lib/license"
import { anyTenantIncludes } from "../lib/selected-plan"
import { resolveSettingsSection, settingsHref, type SettingsSectionId } from "../lib/settings-section"
import { PlanBadge } from "../components/UpgradeNote"
import { PdfBrandingSettings } from "../components/PdfBrandingSettings"
import { BackupReaderSettings } from "../components/BackupReaderSettings"
import { ServicesSettings } from "../components/ServicesSettings"
import { SettingsTransfer } from "../components/SettingsTransfer"
import type { TransferApplyResult } from "../../shared/settings-transfer"
import { WhatsNewDialog, WhatsNewEntryNotes } from "../components/WhatsNewDialog"
import { useWhatsNew } from "../lib/whats-new"
import { useUpdateStatus } from "../lib/update-status"
import { useConfirm } from "~/components/ConfirmDialog"
import { SetupDiagnosticsSetting } from "../components/SetupDiagnostics"

function RestoreWrites({ active }: { active: boolean }) {
  const ui = useUiText()
  const tenants = useTenants().filter(tenant => tenant.credentials?.tenantId)
  const [selected, setSelected] = useState("")
  const tenantId = tenants.some(tenant => tenant.credentials?.tenantId === selected) ? selected : tenants[0]?.credentials?.tenantId
  const { reason } = useTenantAccess(tenantId)
  const denied = reason("restore")
  if (!tenantId) {
    return (
      <Card>
        <CardContent className="pt-6">{ui("settings.connectAndSignInToA")}</CardContent>
      </Card>
    )
  }
  return (
    <div className="space-y-3">
      <label className="block text-sm">
        {ui("settings.restoreHistoryTenant")}
        <select className="ml-3 rounded border bg-background p-2" value={tenantId} onChange={event => setSelected(event.target.value)}>
          {tenants.map(tenant => <option key={tenant.id} value={tenant.credentials!.tenantId}>{tenant.name}</option>)}
        </select>
      </label>
      {denied ? <p role="status">{denied}</p> : <>
      {!reason("restore", ["entra"]) && <IdentityRestoreSafety key={`identity-${tenantId}`} tenantId={tenantId} />}
      <TenantRestoreWrites key={tenantId} tenantId={tenantId} active={active} />
      </>}
    </div>
  )
}

function RestoreAppliedInput({ record, request, onClose }: { record: WriteRecord; request: (body: object) => Promise<void>; onClose: () => void }) {
  const ui = useUiText()
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const inputContainer = useRef<HTMLDivElement>(null)
  const [objectId, setObjectId] = useState(record.state === "reconciled" ? record.objectId ?? "" : "")
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const center = uiKnown(restoreAdminCenter(record.path))
  const description = record.state === "reconciled"
    ? ui("settings.afterCheckingTheOriginalObject", { center })
    : ui("settings.afterCheckingCenterEnterThe", { center })

  useEffect(() => {
    if (saving) inputContainer.current?.focus()
    else if (error) input.current?.focus()
  }, [error, saving])

  const submit = async () => {
    if (saving) return
    const value = objectId.trim()
    if (!isGuid(value)) {
      setError(ui("settings.enterAValidObjectId"))
      return
    }
    setError("")
    setSaving(true)
    try {
      await request({ action: "applied", key: record.key, objectId: value, confirmed: true })
      onClose()
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="mt-3 space-y-3" aria-label={record.state === "reconciled" ? ui("settings.correctAppliedId") : ui("settings.confirmApplied")} onSubmit={event => { event.preventDefault(); void submit() }} onKeyDown={event => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        if (!saving) onClose()
      }
    }}>
      <div ref={inputContainer} tabIndex={-1} className="space-y-1">
        <label htmlFor={id} className="block font-medium">{ui("settings.objectId")}</label>
        <p id={`${id}-description`} className="text-sm text-gray-500">{description}</p>
        <input
          id={id}
          ref={input}
          className="w-full rounded border bg-background p-2 font-mono text-sm"
          value={objectId}
          onChange={event => { setObjectId(event.target.value); setError("") }}
          aria-describedby={`${id}-description${error ? ` ${id}-error` : ""}`}
          aria-invalid={!!error}
          autoFocus
          spellCheck={false}
          disabled={saving}
        />
      </div>
      {error && <p id={`${id}-error`} role="alert" className="text-red-700">{uiKnown(error)}</p>}
      <div className="flex gap-3">
        <Button type="submit" disabled={saving}>{saving ? ui("settings.saving") : ui("settings.saveAppliedId")}</Button>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{ui("common.cancel")}</Button>
      </div>
    </form>
  )
}

function TenantRestoreWrites({ tenantId, active }: { tenantId: string; active: boolean }) {
  const ui = useUiText()
  const { confirm, confirmDialog } = useConfirm()
  const [records, setRecords] = useState<WriteRecord[]>([])
  const [error, setError] = useState("")
  const [editing, setEditing] = useState<string | null>(null)
  const recoveryButton = useRef<{ key: string; button: HTMLButtonElement } | null>(null)
  const refreshButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (editing !== null && !records.some(record => record.key === editing)) setEditing(null)
  }, [editing, records])
  useEffect(() => {
    if (editing === null && recoveryButton.current) {
      const button = recoveryButton.current.button
      if (button.isConnected) button.focus()
      else refreshButton.current?.focus()
      recoveryButton.current = null
    }
  }, [editing])
  const trackRecoveryButton = (key: string, button: HTMLButtonElement | null) => {
    if (button && recoveryButton.current?.key === key) recoveryButton.current.button = button
  }
  const request = async (body: object) => {
    const response = await fetch("/api/restore-journal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, tenantId }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error)
    if (!Array.isArray(data.records)) throw new Error(ui("settings.invalidRestoreHistoryResponse"))
    setError("")
    setRecords(data.records)
  }
  useEffect(() => { void request({ action: "list" }).catch(e => setError(String(e))) }, [])
  return (
    <Card>
      {/* Portaled dialogs render outside the hidden panel, so a hidden panel must not keep one open. Holding the element back keeps the pending confirmation for the return. */}
      {active ? confirmDialog : null}
      <CardHeader>
        <CardTitle>{ui("settings.restoreWriteHistory")}</CardTitle>
        <Button ref={refreshButton} variant="outline" onClick={() => void request({ action: "list" }).catch(e => setError(String(e)))}>{ui("settings.refreshHistory")}</Button>
        <CardDescription>{ui("settings.interruptedWritesStayBlockedAcross")}</CardDescription>
      </CardHeader>
      <CardContent>
        {error && <p role="alert" className="text-red-700">{uiKnown(error)}</p>}
        {!records.length && <p>{ui("settings.noRestoreWritesRecorded")}</p>}
        {records.slice().reverse().map(record => (
          <div key={record.key} className="border-t py-3 text-sm">
            <p className="font-medium">{record.label ?? ui("settings.objectNameUnavailable")}</p>
            <p>{ui("settings.recordAtStateTenantTenant", { recordAt: record.at, state: uiKnown(record.state), tenant: record.tenant })}</p>
            <p className="break-all">{record.method} {record.path}{record.objectId && <> · {ui("settings.objectObjectId", { objectId: record.objectId })}</>}</p>
            {record.state === "reconciled" && (
              <>
                <Button ref={button => trackRecoveryButton(record.key, button)} className="mt-2 mr-2" variant="outline" aria-expanded={editing === record.key} onClick={event => {
                  recoveryButton.current = { key: record.key, button: event.currentTarget }
                  setEditing(record.key)
                }}>{ui("settings.correctAppliedId")}</Button>
                <Button className="mt-2" variant="outline" onClick={async () => {
                  if (await confirm({ title: ui("settings.startANewOperation"), description: ui("settings.startANewOperationWith"), confirmLabel: ui("settings.allowANewOperation") })) {
                    void request({ action: "new-operation", key: record.key, confirmed: true }).catch(e => setError(String(e)))
                  }
                }}>{ui("settings.allowANewOperation")}</Button>
              </>
            )}
            {record.state === "uncertain" && (
              <div className="mt-2 flex gap-3">
                <Button ref={button => trackRecoveryButton(record.key, button)} variant="outline" aria-expanded={editing === record.key} onClick={event => {
                  recoveryButton.current = { key: record.key, button: event.currentTarget }
                  setEditing(record.key)
                }}>{ui("settings.confirmApplied")}</Button>
                <Button variant="outline" onClick={async () => {
                  if (await confirm({ title: ui("settings.allowAnotherAttempt2"), description: ui("settings.iCheckedTheTargetTenant", { center: uiKnown(restoreAdminCenter(record.path)) }), confirmLabel: ui("settings.allowAnotherAttempt") })) {
                    void request({ action: "not-applied", key: record.key, confirmed: true }).catch(e => setError(String(e)))
                  }
                }}>{ui("settings.confirmNotApplied")}</Button>
              </div>
            )}
            {editing === record.key && <RestoreAppliedInput record={record} request={request} onClose={() => setEditing(current => current === record.key ? null : current)} />}
          </div>
        ))}
      </CardContent>
    </Card>
  )
}

/** Notifications moved to the Alerts page in the sidebar; this section points there. */
function NotificationSettings() {
  const ui = useUiText()
  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-3 text-xl font-medium text-gray-900">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><Bell className="h-[18px] w-[18px]" /></span> {ui("common.notifications")}
        </h2>
        <p className="mt-2 text-sm text-gray-500">{ui("settings.alertsChannelsChangeWatchingAnd")}</p>
      </div>
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-6">
          <p className="max-w-2xl text-sm text-gray-600">{ui("settings.sendBackupRestoreDriftAnd")}</p>
          <Link className="inline-flex h-10 items-center gap-2 rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90" to="/portal/alerts">
            <Siren className="h-4 w-4" aria-hidden="true" />
            {ui("settings.openAlerts")}
          </Link>
        </CardContent>
      </Card>
    </div>
  )
}

function BackupsOnDevice() {
  const ui = useUiText()
  // The Change storage dialog can fix the folder too; its changes reach this card.
  const [settings, setSettings] = useBackupSettings((error) => toast(String(error), "error"))
  const [importing, setImporting] = useState(false)
  const { hash } = useLocation()
  const tenants = useTenants()
  // A shared folder can hold tenants another device backs up with its own key; only this device's tenants matter.
  const { reason } = useTenantAccess(tenants.flatMap(t => t.credentials?.tenantId ?? []))
  const inventory = useLocalInventoryProblems(settings, localTenantIds(tenants))

  useEffect(() => {
    if (hash !== "#recovery-key") return
    const button = document.getElementById("save-recovery-key")
    button?.scrollIntoView({ block: "center" })
    button?.focus({ preventScroll: true })
  }, [hash])

  const run = async (action: () => Promise<void>) => {
    try {
      await action()
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><HardDrive className="h-[18px] w-[18px]" /></span> {ui("settings.backupsOnThisDevice")}
        </CardTitle>
        <CardDescription>
          {ui("settings.forTenantsThatKeepBackups")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 px-7 pb-7">
        <Button variant="outline" onClick={() => void run(async () => {
          const result = await bridge.backups.importArchive()
          if (result.imported) {
            setSettings(await bridge.backups.settings())
            toast(ui("settings.importedBackupIdSelectThis", { backupId: result.backupId, tenantId: result.tenantId }), "success")
          }
        })}><Upload className="mr-2 h-4 w-4" /> {ui("settings.importBackupArchive")}</Button>
        <UnreadableBackupsNotice settings={settings} affected={inventory.affected.length > 0} checking={inventory.checking} onChange={setSettings} />
        <div className="space-y-2">
          <p className="text-xs font-medium text-gray-500">{ui("settings.folder")}</p>
          <p className="break-all rounded-2xl bg-gray-50 px-4 py-3 font-mono text-xs text-gray-700">{settings?.localFolder ?? "..."}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" title={reason("config.edit")} disabled={!!reason("config.edit")} onClick={() => void run(async () => setSettings(await bridge.backups.chooseFolder()))}>
              <FolderOpen className="mr-2 h-4 w-4" /> {ui("settings.changeFolder")}
            </Button>
            <Button variant="ghost" size="sm" title={reason("raw.export")} disabled={!!reason("raw.export")} onClick={() => void run(() => bridge.backups.openFolder())}>
              {ui("settings.openFolder")}
            </Button>
          </div>
          {typeof __TV_LAB_BUILD__ !== "undefined" && __TV_LAB_BUILD__ && settings?.labFolderReadOnly && (
            <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900" role="status">
              {/* i18n-ignore: lab builds only */}
              <p>TenuVault Lab can browse this folder. It needs a separate folder to save backups and run retention.</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => void run(async () => setSettings(await bridge.backups.useLabFolder(false)))}>
                  {/* i18n-ignore: lab builds only */}
                  Use the TenuVault Lab Backups folder
                </Button>
                {settings.canCopyLabBackups && <Button variant="outline" size="sm" onClick={() => void run(async () => setSettings(await bridge.backups.useLabFolder(true)))}>
                  {/* i18n-ignore: lab builds only */}
                  Copy verified Lab backups
                </Button>}
              </div>
            </div>
          )}
          <p className="text-xs text-gray-500">
            {ui("settings.changingTheFolderDoesNot")}
          </p>
        </div>

        <div className="space-y-2 border-t border-gray-100 pt-5">
          <RecoveryKeyNotice settings={settings} />
          <p className="flex items-center gap-2 text-sm font-medium text-gray-900">
            <Lock className="h-4 w-4" /> {ui("settings.encryptionKey")}
          </p>
          <p className="text-sm text-gray-600">
            {navigator.platform.startsWith("Mac")
              ? ui("settings.theKeyIsProtectedByYour")
              : ui("settings.theKeyIsProtectedBy")}
          </p>
          <p className="text-xs text-gray-500">
            {ui("settings.keyFingerprint")}{" "}<span className="font-mono">{settings?.keyFingerprint ?? "..."}</span>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              id="save-recovery-key" title={reason("recovery.key")} disabled={!!reason("recovery.key")}
              variant="outline"
              size="sm"
              onClick={() =>
                void run(async () => {
                  const result = await bridge.backups.exportRecoveryKey()
                  if (result.saved) {
                    setSettings(await bridge.backups.settings())
                    toast(ui("settings.recoveryKeySavedToPath", { path: result.path }), "success")
                  }
                })
              }
            >
              <Save className="mr-2 h-4 w-4" /> {ui("settings.saveRecoveryKey")}
            </Button>
            <Button variant="ghost" size="sm" title={reason("recovery.key")} disabled={!!reason("recovery.key")} onClick={() => setImporting((v) => !v)}>
              <Upload className="mr-2 h-4 w-4" /> {ui("settings.importARecoveryKey")}
            </Button>
          </div>
          {importing && (
            <RecoveryKeyImport
              onImported={(imported) => {
                setSettings(imported)
                setImporting(false)
                toast(ui("settings.recoveryKeyImported"), "success")
              }}
              onError={(message) => toast(message, "error")}
            />
          )}
        </div>
      </CardContent>
    </Card>
  )
}

function currentChoice(tenant: Tenant): StorageChoice | undefined {
  const resources = tenant.resources
  if (!resources?.storageAccountName) return undefined
  if (resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)) return { kind: "local" }
  return {
    kind: "azure",
    storageAccountName: resources.storageAccountName,
    subscriptionId: resources.subscriptionId,
    resourceGroupName: resources.resourceGroupName,
    location: resources.resourceGroupLocation ?? "",
  }
}

/** Remembered sign-ins for proxies that require authentication; shown only when there is one. */
export function ProxySignInSettings() {
  const ui = useUiText()
  const [saved, setSaved] = useState<ProxyCredentialSummary[]>([])
  const [forgetting, setForgetting] = useState(false)
  useEffect(() => {
    const load = () => void bridge.proxy.saved().then((list) => setSaved(list ?? []), () => undefined)
    load()
    return bridge.proxy.onSavedChanged(load)
  }, [])
  if (!saved.length) return null
  const forget = async () => {
    setForgetting(true)
    try {
      setSaved((await bridge.proxy.forget()) ?? [])
      toast(ui("settings.proxySignInForgottenTenuvault"), "success")
    } catch (error) {
      toast(error instanceof Error ? error.message : ui("settings.theProxySignInCould"), "error")
    } finally {
      setForgetting(false)
    }
  }
  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><Network className="h-[18px] w-[18px]" /></span> {ui("settings.proxySignIn")}
        </CardTitle>
        <CardDescription>{ui("settings.credentialsTenuvaultUsesForA")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center justify-between gap-4 px-7 pb-7 text-sm text-gray-700">
        <ul className="space-y-1">
          {saved.map((entry) => (
            <li key={entry.proxy}>
              <UiText id="settings.proxyAsUsername" values={{ proxy: entry.proxy, username: entry.username }} components={{ span: <span className="font-medium text-gray-900" /> }} />
              <span className="text-gray-500">{" "}{entry.saved ? ui("settings.savedOnThisComputer") : ui("settings.untilTenuvaultQuits")}</span>
            </li>
          ))}
        </ul>
        <Button variant="outline" size="sm" disabled={forgetting} onClick={() => void forget()}>{ui("settings.forgetProxySignIn")}</Button>
      </CardContent>
    </Card>
  )
}

export function TenantSettings({ active }: { active: boolean }) {
  const ui = useUiText()
  const { hash } = useLocation()
  const [params, setParams] = useSearchParams()
  const { confirm, confirmDialog } = useConfirm()
  const tenants = useTenants()
  const { updateTenant } = useTenantOperations()
  const [accounts, setAccounts] = useState<SignedInAccount[]>([])
  const [editing, setEditing] = useState<Tenant | null>(null)
  const [choice, setChoice] = useState<StorageChoice | null>(null)
  // The Change storage dialog closes while its section is hidden; its chooser draft lives here so the reopened dialog picks up where the admin left off.
  const [storageDraft, setStorageDraft] = useState<StorageChooserDraft | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    const target = params.get("storage")
    const tenant = active && target && tenants.find(item => item.credentials?.tenantId.toLowerCase() === target)
    if (!tenant) return
    setChoice(null)
    setStorageDraft(null)
    setEditing(tenant)
    const next = new URLSearchParams(params)
    next.delete("storage")
    setParams(next, { replace: true })
  }, [active, params, setParams, tenants])

  const refresh = () => void bridge.auth.accounts().then(setAccounts)
  useEffect(refresh, [])
  // With app sign-in, an administrator's sign-in ends by itself while this page is open.
  useEffect(() => bridge.auth.onAccountsChanged(refresh), [])

  const signIn = async (tenant: Tenant) => {
    const { tenantId, appId } = tenant.credentials!
    if (!appId) return
    setBusy(tenantId)
    try {
      if (isTenuVaultApp(appId)) {
        const outcome = await bridge.auth.switchConnection(tenantId, { method: "tenuvaultApp" })
        if ("error" in outcome) throw new Error(outcome.error.message)
        toast(ui("common.tenuvaultAppPermissionsVerified"), "success")
      } else {
        const account = await bridge.auth.reauthenticate(tenantId, appId)
        toast(ui("common.signedInAsUsername2", { username: account.username }), "success")
      }
      refresh()
    } catch (error) {
      toast(error instanceof Error ? error.message : ui("common.signInFailed"), "error")
    } finally {
      setBusy(null)
    }
  }

  const saveStorage = async () => {
    if (!editing?.credentials || !choice) return
    if (choice.kind === "local" && editing.resources?.storageAccountName && !editing.resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && !await confirm(localSwitchConfirmation())) return
    updateTenant(editing.id, changeTenantStorage(editing, choice))
    toast(choice.kind === "local"
      ? ui("settings.backupsForTenantNameNow", { tenantName: editing.name })
      : ui("settings.backupsForTenantNameNowGo", { tenantName: editing.name, storageAccountName: choice.storageAccountName }), "success")
    setStorageDraft(null)
    setEditing(null)
  }

  return (
    <Card>
      {confirmDialog}
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><KeyRound className="h-[18px] w-[18px]" /></span> {ui("common.tenants")}
        </CardTitle>
        <CardDescription>{ui("settings.whoYouAreSignedIn")}</CardDescription>
      </CardHeader>
      <CardContent className="px-7 pb-7">
        {tenants.length === 0 ? (
          <p className="text-sm text-gray-600">
            <UiText id="settings.noTenantsYetSetUp" components={{ a: <Link to="/portal/onboarding" className="text-blue-600 hover:underline" /> }} />
          </p>
        ) : (
          <div className="divide-y divide-gray-100">
            {tenants.map((tenant) => {
              const tenantId = tenant.credentials?.tenantId ?? ""
              const account = accounts.find((a) => a.tenantId === tenantId.toLowerCase())
              const hasClientId = Boolean(tenant.credentials?.appId)
              return (
                <div key={tenant.id} id={`sign-in-${tenantId.toLowerCase()}`} className="scroll-mt-4 py-4 first:pt-1 last:pb-0">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-gray-900">{tenant.name}</p>
                      <p className="break-words text-xs text-gray-500">
                        {!hasClientId ? ui("settings.signInMethodRequired") : account?.app ? ui("settings.appSignInNoAdministrator") : account ? ui("common.signedInAsUsername", { username: account.username }) : ui("common.notSignedIn")} · {ui("settings.backupsStorage", { storage: uiKnown(storageLabel(tenant.resources?.storageAccountName)) })}
                      </p>
                    </div>
                    {hasClientId && <Button variant="outline" size="sm" onClick={() => void signIn(tenant)} disabled={busy === tenantId || !tenant.credentials}>
                      {busy === tenantId && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      {account?.app ? ui("settings.signInAsAdministrator") : account ? ui("settings.signInAgain") : ui("common.signIn")}
                    </Button>}
                    <Button variant="ghost" size="sm" onClick={() => { setChoice(null); setStorageDraft(null); setEditing(tenant) }} disabled={!tenant.credentials}>
                      {ui("settings.changeStorage")}
                    </Button>
                  </div>
                  {tenant.credentials && <TenantConnectionSettings
                    key={tenantId}
                    tenantId={tenantId}
                    clientId={tenant.credentials.appId}
                    initialPack={active && hash === `#sign-in-${tenantId.toLowerCase()}` ? params.get("pack") ?? undefined : undefined}
                    onChanged={appId => {
                      updateTenant(tenant.id, { credentials: { ...tenant.credentials!, appId } })
                      refresh()
                    }}
                    onAccountsChanged={refresh}
                  />}
                </div>
              )
            })}
          </div>
        )}
      </CardContent>

      <Dialog open={active && Boolean(editing)} onOpenChange={(open) => { if (!open) { setStorageDraft(null); setEditing(null) } }}>
        <DialogContent className="sm:max-w-[620px]">
          <DialogHeader>
            <DialogTitle>{ui("settings.backupStorageForEditingName", { editingName: editing?.name })}</DialogTitle>
            <DialogDescription>
              {ui("settings.newBackupsGoToThe")}
            </DialogDescription>
          </DialogHeader>
          {editing?.credentials && (
            <StorageChooser
              tenantId={editing.credentials.tenantId}
              clientId={editing.credentials.appId}
              initial={currentChoice(editing)}
              savedAzure={savedAzureStorage(editing)}
              initialDraft={storageDraft ?? undefined}
              onChange={setChoice}
              onDraftChange={setStorageDraft}
            />
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setStorageDraft(null); setEditing(null) }}>{ui("common.cancel")}</Button>
            <Button disabled={!choice} onClick={saveStorage}>{ui("common.save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

function allowsCustomRetention(days: number): boolean {
  return days !== 0 && days <= COMMUNITY_RETENTION_DAYS
}

export function BackgroundAndRetention() {
  const ui = useUiText()
  const tenants = useTenants()
  const { status: licenseStatus } = useLicense()
  const [prefs, setPrefs] = useState<AppPreferences | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [launcher, setLauncher] = useState<BackgroundLaunchStatus | null>(null)
  const [checkBusy, setCheckBusy] = useState(true)
  const [checkError, setCheckError] = useState<string | null>(null)
  const checkLauncher = async (retry = false) => {
    setCheckBusy(true)
    try {
      const result = await (retry ? bridge.backgroundLaunch.retry() : bridge.backgroundLaunch.status())
      setLauncher(result)
      setCheckError(result.error ?? null)
    } catch {
      setCheckError(ui("settings.couldNotCheckBackgroundBackups"))
    } finally {
      setCheckBusy(false)
    }
  }
  const load = () => {
    setLoadError(null)
    Promise.all([bridge.app.info(), bridge.preferences.get()]).then(([nextInfo, nextPrefs]) => {
      setInfo(nextInfo)
      setPrefs(nextPrefs)
    }, (error: unknown) => setLoadError(error instanceof Error ? error.message : String(error)))
  }
  useEffect(() => { void checkLauncher() }, [])
  useEffect(load, [])
  const set = async (changes: Partial<AppPreferences>) => {
    try {
      if (changes.closedAppBackups !== undefined) setCheckBusy(true)
      setPrefs(await bridge.preferences.set(changes))
      if (changes.closedAppBackups !== undefined) await checkLauncher()
    } catch (error) {
      if (changes.closedAppBackups !== undefined) setCheckBusy(false)
      toast(error instanceof Error ? error.message : String(error), "error")
    }
  }
  if (loadError) return <SectionLoadError title={ui("settings.backgroundBackups")} icon={MonitorCog} message={loadError} onRetry={load} />
  if (!prefs || !info) return null
  const mac = info.platform === "darwin"
  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><MonitorCog className="h-[18px] w-[18px]" /></span> {ui("settings.backgroundBackups")}
        </CardTitle>
        <CardDescription>{ui("settings.controlWhenScheduledBackupsCan")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-7 pb-7 text-sm text-gray-700">
        <div className="rounded-xl border border-gray-200 p-4">
          <label className="flex items-center gap-3 font-medium">
            <input type="checkbox" className="h-4 w-4" checked={prefs.closedAppBackups} disabled={checkBusy || launcher?.supported === false} onChange={(e) => void set({ closedAppBackups: e.target.checked })} />
            {ui("settings.runScheduledBackupsWhenTenuvault")}
          </label>
          {checkError && !checkBusy ? (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <p role="alert">{uiKnown(checkError)}</p>
              <Button variant="outline" size="sm" onClick={() => void checkLauncher(true)}>{ui("common.retry")}</Button>
            </div>
          ) : (
            <p className="mt-2" role="status">{checkBusy ? ui("common.checking2")
              : launcher?.supported === false ? ui("settings.availableInInstalledWindowsAnd")
              : !prefs.closedAppBackups ? ui("common.off")
              : launcher?.active ? mac
                ? ui("settings.activeALaunchagentChecksFor")
                : ui("settings.activeWindowsTaskSchedulerChecks")
              : ui("settings.turnsOnWhenATenant")}</p>
          )}
          <p className="mt-2 text-xs">{ui("settings.backupsNeedAnAwakeComputer")}</p>
          <p className="mt-2 text-xs">{ui("settings.missedBackupsRunAtThe")}</p>
          <p className="mt-2 text-xs"><UiText id="settings.toRunBackupsWithNobody" components={{ a: <a className="font-medium underline" href={CLOUD_BACKUP_GUIDE_URL} target="_blank" rel="noreferrer" /> }} /></p>
        </div>
        <label className="flex items-center gap-3">
          <input type="checkbox" className="h-4 w-4" checked={prefs.startAtLogin} onChange={(e) => void set({ startAtLogin: e.target.checked })} />
          {mac ? ui("settings.startTenuvaultInTheMenu") : ui("settings.startTenuvaultInTheTray")}
        </label>
        <label className="flex items-center gap-3">
          <input type="checkbox" className="h-4 w-4" checked={prefs.keepRunningInTray} onChange={(e) => void set({ keepRunningInTray: e.target.checked })} />
          {mac ? ui("settings.keepRunningInTheMenu") : ui("settings.keepRunningInTheTray")}
        </label>
        {(() => {
          const connected = tenants.filter((tenant) => tenant.credentials?.tenantId)
          const plans = connected.map((tenant) => tenantPlan(licenseStatus?.tenants.find((entry) => entry.tenantId.toLowerCase() === tenant.credentials!.tenantId.toLowerCase())))
          const allCommunity = connected.length > 0 && plans.every((plan) => plan === "community")
          const gated = allCommunity && !allowsCustomRetention(prefs.retentionDays)
          const canEditTiers = plans.some((plan) => plan !== null && allows(plan, "customRetention"))
          const savedTiers = !!(prefs.retentionMonths || prefs.retentionYears)
          const summary = retentionTierSummary(canEditTiers ? prefs.retentionDays : effectiveRetentionDays(prefs.retentionDays, null), prefs)
          return (
            <>
              <div className="flex items-center gap-3 border-t border-gray-100 pt-4">
                <label htmlFor="retention" className="flex items-center gap-2">{ui("settings.keepBackupsFor")}{allCommunity && <PlanBadge feature="customRetention" />}</label>
                <select
                  id="retention"
                  className="h-10 rounded-full border border-gray-300 bg-white px-4"
                  value={prefs.retentionDays}
                  onChange={(e) => void set({ retentionDays: Number(e.target.value) })}
                >
                  {/* A saved value outside the presets, for example from an imported settings file, is listed as it is. */}
                  {[...new Set([7, 14, 30, 60, 90, 180, 365, prefs.retentionDays])].filter((days) => days > 0).sort((a, b) => a - b).map((days) => (
                    <option key={days} value={days} disabled={allCommunity && days > COMMUNITY_RETENTION_DAYS}>
                      {allCommunity && days > COMMUNITY_RETENTION_DAYS
                        ? ui("settings.countDaysPro", { count: days })
                        : ui("settings.countDays", { count: days })}
                    </option>
                  ))}
                  <option value={0} disabled={allCommunity}>{allCommunity ? ui("settings.foreverPro") : ui("settings.forever")}</option>
                </select>
              </div>
              <div className="flex flex-wrap gap-x-6 gap-y-3">
                {(["retentionMonths", "retentionYears"] as const).map((key) => {
                  const saved = prefs[key] ?? 0
                  const monthly = key === "retentionMonths"
                  return (
                    <div key={key}>
                      <label htmlFor={key} className="block font-medium">{monthly ? ui("settings.monthlyCopies") : ui("settings.yearlyCopies")}</label>
                      <div className="mt-1 flex items-center gap-2">
                        <input
                          key={saved}
                          id={key}
                          type="number"
                          className="h-10 w-24 rounded-full border border-gray-300 bg-white px-4 disabled:opacity-50"
                          min={0}
                          max={RETENTION_TIER_LIMITS[key]}
                          step={1}
                          defaultValue={saved}
                          disabled={!canEditTiers || prefs.retentionDays === 0}
                          aria-describedby="retention-tier-help"
                          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur() }}
                          onBlur={(e) => {
                            const value = e.currentTarget.valueAsNumber
                            e.currentTarget.value = String(saved)
                            if (value !== saved && validRetentionTier(key, value)) void set({ [key]: value })
                            else if (!validRetentionTier(key, value)) toast(ui("settings.enterAWholeNumberFrom", { max: RETENTION_TIER_LIMITS[key] }), "error")
                          }}
                        />
                        <span>{monthly ? ui("settings.months") : ui("settings.years")}</span>
                      </div>
                    </div>
                  )
                })}
              </div>
              <p id="retention-tier-help" className="text-xs text-gray-500">
                {!canEditTiers ? (savedTiers
                  ? ui("settings.yourSavedMonthlyAndYearly")
                  : ui("settings.monthlyAndYearlyCopiesAre"))
                  : prefs.retentionDays === 0 ? ui("settings.foreverKeepsEveryBackup")
                    : ui("settings.keepsOneCompleteBackupPer")}
              </p>
              {summary && <p role="status" className="font-medium">{summary}</p>}
              <p className="text-xs text-gray-500">
                {ui("settings.olderBackupsAreDeletedAfter", { count: COMMUNITY_RETENTION_DAYS })}
              </p>
              {gated && (
                <p role="note" className="text-xs text-gray-700">
                  {prefs.retentionDays === 0
                    ? ui("settings.yourSavedChoiceIsForever", { effectiveDays: effectiveRetentionDays(0, "community") })
                    : ui("settings.yourSavedChoiceIsSaved", { savedDays: prefs.retentionDays, effectiveDays: effectiveRetentionDays(prefs.retentionDays, "community") })}
                </p>
              )}
            </>
          )
        })()}
      </CardContent>
    </Card>
  )
}

export function Updates() {
  const ui = useUiText()
  const [prefs, setPrefs] = useState<AppPreferences | null>(null)
  const { status, check, install } = useUpdateStatus()
  const [requesting, setRequesting] = useState(false)
  const [installError, setInstallError] = useState<string>()
  const installing = requesting || status.state === "installing"
  const { state: whatsNewState } = useWhatsNew()
  const [whatsNewOpen, setWhatsNewOpen] = useState(false)
  const [pendingNotesOpen, setPendingNotesOpen] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const load = () => {
    setLoadError(null)
    bridge.preferences.get().then(setPrefs, (error: unknown) => setLoadError(error instanceof Error ? error.message : String(error)))
  }
  useEffect(load, [])
  const restart = async (version: string) => {
    setRequesting(true)
    setInstallError(undefined)
    try { await install(version) }
    catch (error) { setInstallError(error instanceof Error ? error.message : String(error)) }
    finally { setRequesting(false) }
  }
  const set = async (changes: Partial<AppPreferences>) => {
    setSaveError(null)
    try {
      setPrefs(await bridge.preferences.set(changes))
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
    }
  }
  if (loadError) return <SectionLoadError title={ui("settings.updates")} icon={Download} message={loadError} onRetry={load} />
  if (!prefs) return null
  const describe = () => {
    switch (status.state) {
      case "checking":
        return ui("settings.checkingForUpdates")
      case "not-available":
        return ui("settings.tenuvaultIsUpToDate")
      case "downloading":
        return ui("settings.downloadingVersionVersionPercent", { version: status.version, percent: status.percent })
      case "ready":
        return ui("settings.versionVersionIsReadyTo", { version: status.version })
      case "installing":
        return ui(status.onQuit ? "settings.installOnQuit" : "settings.restartingForUpdate", { version: status.version })
      case "error":
        if (status.phase === "install") return ui("settings.installUpdateFailed", { message: uiKnown(status.message) })
        if (status.phase === "download") return ui("settings.downloadUpdateFailed", { message: uiKnown(status.message) })
        return ui("settings.couldNotCheckForUpdates", { message: uiKnown(status.message) })
      case "disabled":
        return prefs.autoUpdateManaged ? ui("settings.yourOrganizationManagesUpdatesFor") : ui("settings.automaticUpdatesAreOff")
      default:
        return ""
    }
  }
  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><Download className="h-[18px] w-[18px]" /></span> {ui("settings.updates")}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 px-7 pb-7 text-sm text-gray-700">
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={prefs.autoUpdate}
            disabled={prefs.autoUpdateManaged || installing}
            onChange={(e) => void set({ autoUpdate: e.target.checked })}
          />
          {ui("settings.downloadAndInstallUpdatesAutomatically")}
        </label>
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={prefs.nightlyUpdates}
            disabled={prefs.autoUpdateManaged || !prefs.autoUpdate || installing}
            onChange={(e) => void set({ nightlyUpdates: e.target.checked })}
          />
          {ui("settings.getNightlyBuilds")}
        </label>
        {saveError && <p role="alert" className="text-red-700">{ui("settings.couldNotSaveTheUpdate", { error: uiKnown(saveError) })}</p>}
        <p className="text-xs text-gray-500">
          {ui("settings.enableThisToTryPreview")}
        </p>
        {whatsNewState?.currentVersion && <p className="font-medium">{ui("common.tenuvaultVersion", { version: whatsNewState.currentVersion })}</p>}
        {status.previousInstall && !installing && <p role="alert" className="rounded-xl bg-amber-50 p-3 text-amber-900">
          {ui(status.previousInstall.onQuit ? "settings.stillRunningAfterQuit" : "settings.stillRunningAfterRestart", { version: status.previousInstall.version, runningVersion: status.previousInstall.runningVersion })}
        </p>}
        <p role={status.state === "error" ? "alert" : "status"} className={status.state === "error" ? "text-red-700" : "text-gray-600"}>{describe()}</p>
        {status.state === "ready" && installError && <p role="alert" className="text-red-700">{ui("settings.installUpdateFailed", { message: uiKnown(installError) })}</p>}
        <div className="flex gap-2">
          {status.state === "ready" || status.state === "installing" ? (
            <Button size="sm" disabled={installing} className="bg-blue-600 hover:bg-blue-700" onClick={() => void restart(status.version)}>
              {installing ? ui("updateSidebarLabel.installingUpdate") : ui("settings.restartAndUpdate")}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={!prefs.autoUpdate || status.state === "checking" || status.state === "downloading"} onClick={() => void check()}>
              <RefreshCw className="mr-2 h-4 w-4" /> {ui("common.checkNow")}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setWhatsNewOpen(true)}>
            {whatsNewState?.hasUnseen ? ui("settings.whatsNewInYourVersion") : ui("common.whatsNew")}
          </Button>
        </div>
        {(() => {
          const pendingVersion = status.state === "downloading" || status.state === "ready" ? status.version : null
          const pending = pendingVersion ? whatsNewState?.entries.find((entry) => entry.version === pendingVersion) : undefined
          if (!pending) return null
          return (
            <div className="space-y-2">
              <button type="button" className="text-sm font-medium text-blue-600 hover:underline" aria-expanded={pendingNotesOpen} onClick={() => setPendingNotesOpen((current) => !current)}>
                {pendingNotesOpen
                  ? ui("settings.hideWhatIsNewIn", { version: pendingVersion })
                  : ui("settings.showWhatIsNewIn", { version: pendingVersion })}
              </button>
              {pendingNotesOpen && <WhatsNewEntryNotes entry={pending} />}
            </div>
          )
        })()}
        <WhatsNewDialog open={whatsNewOpen} onOpenChange={setWhatsNewOpen} />
      </CardContent>
    </Card>
  )
}

/** A settings section whose saved state could not be read, with a retry. */
function SectionLoadError({ title, icon: Icon, message, onRetry }: { title: string; icon: LucideIcon; message: string; onRetry: () => void }) {
  const ui = useUiText()
  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><Icon className="h-[18px] w-[18px]" /></span> {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3 px-7 pb-7 text-sm">
        <p role="alert" className="text-red-700">{ui("settings.theseSettingsCouldNotBe", { message: uiKnown(message) })}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>{ui("common.tryAgain")}</Button>
      </CardContent>
    </Card>
  )
}

function About({ active }: { active: boolean }) {
  const ui = useUiText()
  const [info, setInfo] = useState<AppInfo | null>(null)
  // Without the app info only the version number is left out.
  useEffect(() => void bridge.app.info().then(setInfo, () => undefined), [])
  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><Info className="h-[18px] w-[18px]" /></span> {ui("settings.about")}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 px-7 pb-7 text-sm text-gray-700">
        {/* i18n-ignore: product name */}
        <p>TenuVault Desktop {info?.version ?? ""}</p>
        <p>
          {ui("settings.tenuvaultTalksToMicrosoftSign")}
        </p>
        <p>
          <Link to="/license" className="text-blue-600 hover:underline">{ui("common.license")}</Link>
          {" · "}
          <LicenseAgreementLink active={active} />
          {" · "}
          <button type="button" className="text-blue-600 hover:underline" onClick={() => void bridge.app.openExternal("https://tenuvault.com/")}>
            {ui("settings.websiteAndSupport")}
          </button>
        </p>
        <SetupDiagnosticsSetting />
      </CardContent>
    </Card>
  )
}

export function AppearanceSettings() {
  const density = useSidebarDensity()
  const ui = useUiText()
  return (
    <Card>
      <CardHeader className="p-7 pb-4">
        <CardTitle className="flex items-center gap-3 text-xl font-medium">
          <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><SunMoon className="h-[18px] w-[18px]" /></span> {ui("settings.appearance")}
        </CardTitle>
        <CardDescription>{ui("settings.howTenuvaultLooksOnThis")}</CardDescription>
      </CardHeader>
      <CardContent className="px-7 pb-7">
        <label className="flex items-center gap-3 text-sm font-medium text-gray-600">{ui("settings.appearance")}
          <select className="h-10 rounded-full border border-gray-200 bg-white px-4 text-gray-900" defaultValue={getAppearance()} onChange={e => setAppearance(e.target.value as Appearance)}>
            <option value="system">{ui("settings.useSystemSetting")}</option><option value="light">{ui("common.light")}</option><option value="dark">{ui("common.dark")}</option>
          </select>
        </label>
        <label className="mt-4 flex flex-wrap items-center gap-3 text-sm font-medium text-gray-600">{ui("settings.sidebarDensity")}
          <select className="h-10 rounded-full border border-gray-200 bg-white px-4 text-gray-900" value={density} onChange={e => setSidebarDensity(e.target.value as SidebarDensity)}>
            <option value="compact">{ui("settings.densityCompact")}</option>
            <option value="balanced">{ui("settings.densityBalanced")}</option>
            <option value="roomy">{ui("settings.densityRoomy")}</option>
          </select>
        </label>
        <LanguageSetting />
      </CardContent>
    </Card>
  )
}

const SECTIONS: { id: SettingsSectionId; title: UiKey; icon: typeof KeyRound; feature?: Feature }[] = [
  { id: "signin", title: uiSource("settings.signIn"), icon: KeyRound },
  { id: "services", title: uiSource("settings.servicesAndPermissions"), icon: ShieldCheck },
  { id: "storage", title: uiSource("settings.storageAndRecovery"), icon: HardDrive },
  { id: "background", title: uiSource("settings.backgroundBackups"), icon: MonitorCog },
  { id: "notifications", title: uiSource("common.notifications"), icon: Bell, feature: "notifications" },
  { id: "branding", title: uiSource("settings.pdfBranding"), icon: Palette, feature: "pdfBranding" },
  { id: "transfer", title: uiSource("settings.importAndExport"), icon: ArrowLeftRight },
  { id: "updates", title: uiSource("settings.updates"), icon: Download },
  { id: "appearance", title: uiSource("settings.appearance"), icon: SunMoon },
  { id: "about", title: uiSource("settings.about"), icon: Info },
]

/**
 * The list of settings sections. A section for a paid feature shows its plan badge once it is known
 * that no tenant on this computer has a plan that includes it, the rule the PDF branding section
 * uses. No badge while the license status loads or does not list a signed-in tenant as signed in
 * yet (`anyTenantIncludes`). The section stays open on every plan.
 */
export function SettingsSectionNav({ section }: { section: SettingsSectionId }) {
  const ui = useUiText()
  const { status, signedInTenantIds } = useLicense()
  return (
    <nav data-settings-sections aria-label={ui("settings.settingsSections")} className="flex gap-1 overflow-x-auto p-1 xl:sticky xl:top-8 xl:w-60 xl:shrink-0 xl:flex-col xl:overflow-visible xl:p-0">
      {SECTIONS.map(({ id, title, icon: Icon, feature }) => (
        <Link
          key={id}
          to={settingsHref(id)}
          aria-current={section === id ? "page" : undefined}
          className={cn(
            "flex min-h-10 shrink-0 items-center gap-3 rounded-full px-4 py-2.5 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
            section === id
              ? "bg-primary text-primary-foreground"
              : "text-gray-600 hover:bg-secondary hover:text-foreground dark:text-gray-400",
          )}
        >
          <Icon className="h-[18px] w-[18px]" />
          <span className="break-words">{ui(title)}</span>
          {feature && anyTenantIncludes(status, signedInTenantIds, feature) === false && <PlanBadge feature={feature} className="ml-auto" />}
        </Link>
      ))}
    </nav>
  )
}

/** The Settings section that shows an imported setting, so it can load again after the import. */
function sectionOfImportItem(id: string): SettingsSectionId | null {
  if (id === "app:retentionDays" || id === "app:retentionMonths" || id === "app:retentionYears" || id === "app:keepRunningInTray" || id === "app:startAtLogin") return "background"
  if (id === "app:autoUpdate" || id === "app:nightlyUpdates") return "updates"
  if (id === "app:appearance") return "appearance"
  if (id === "app:pdfBranding") return "branding"
  if (id.includes(":service:")) return "services"
  return null
}

export default function SettingsPage() {
  const ui = useUiText()
  const [searchParams] = useSearchParams()
  // After an import, only the sections whose settings were applied load again; others keep unsaved edits.
  const [reloads, setReloads] = useState<Partial<Record<SettingsSectionId, number>>>({})
  const reloadApplied = useCallback((result: TransferApplyResult) => {
    const sections = new Set(result.items.filter((entry) => entry.outcome === "applied").map((entry) => sectionOfImportItem(entry.id)).filter((id) => id !== null))
    if (sections.size) setReloads((current) => Object.fromEntries([...Object.entries(current), ...[...sections].map((id) => [id, (current[id] ?? 0) + 1])]))
  }, [])
  const { hash } = useLocation()
  const section = resolveSettingsSection(searchParams.get("section"), hash)
  const copyTenant = hash === "#secondary-copies" ? searchParams.get("tenant") ?? undefined : undefined

  // Keep every panel mounted and only toggle visibility, so unsaved edits and
  // loaded state survive switching sections. Start each section at the top,
  // except when a deep link targets a control inside the storage section.
  useEffect(() => {
    if (hash === "#azure-settings-sync" || hash === "#secondary-copies" || (hash.startsWith("#sign-in-") && isGuid(hash.slice("#sign-in-".length)))) {
      const frame = requestAnimationFrame(() => document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: "nearest" }))
      return () => cancelAnimationFrame(frame)
    }
    if (hash !== "#recovery-key") window.scrollTo({ top: 0 })
  }, [section, hash])

  // In the narrow row layout the active entry can sit outside the scrollable
  // strip after a deep link. Scroll the strip sideways only; scrollIntoView
  // would also move the page and push a focused control out of view.
  useEffect(() => {
    if (!window.matchMedia("(max-width: 1279px)").matches) return
    const link = document.querySelector('nav[data-settings-sections] [aria-current="page"]')
    const strip = link?.parentElement
    if (!link || !strip) return
    const linkBox = link.getBoundingClientRect()
    const stripBox = strip.getBoundingClientRect()
    if (linkBox.left < stripBox.left) strip.scrollLeft += linkBox.left - stripBox.left - 4
    else if (linkBox.right > stripBox.right) strip.scrollLeft += linkBox.right - stripBox.right + 4
  }, [section])

  // Hiding a panel closes its dialogs; their focus return targets are hidden
  // too, so land focus on the active section entry instead of losing it.
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    const landFocus = () => {
      const focused = document.activeElement
      if (!focused || focused === document.body || focused.closest("section[hidden]")) {
        document.querySelector<HTMLElement>('nav[data-settings-sections] [aria-current="page"]')?.focus({ preventScroll: true })
      }
    }
    // Dialogs of the hidden panel are already gone (they skip their exit
    // animation), so their focus has dropped to the page by now.
    landFocus()
    // A portaled layer that still animates out holds focus until it leaves
    // the DOM, so keep checking while nodes are removed, then stop watching.
    const observer = new MutationObserver(landFocus)
    observer.observe(document.body, { childList: true, subtree: true })
    const stop = setTimeout(() => observer.disconnect(), 1000)
    return () => {
      observer.disconnect()
      clearTimeout(stop)
    }
  }, [section])

  const panel = (id: SettingsSectionId, content: ReactNode) => (
    <section key={id} id={`settings-${id}`} hidden={section !== id}>
      {/* A dialog this panel owns closes at once when the panel hides, in the same commit, so focus can land below. */}
      <DialogAnimationProvider value={section === id}><Fragment key={id === "background" ? 0 : reloads[id] ?? 0}>{content}</Fragment></DialogAnimationProvider>
    </section>
  )

  return (
    <div className="p-6 lg:p-8">
      <div className="pb-2">
        <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.settings")}</h1>
        <p className="mt-2 text-lg text-gray-500">{ui("settings.signInServicesAndPermissions")}</p>
      </div>
      <div className="mt-4 flex flex-col gap-6 xl:flex-row xl:items-start">
        <SettingsSectionNav section={section} />
        <div className="min-w-0 w-full max-w-5xl flex-1">
          {panel("signin", <div className="space-y-6"><TenantSettings active={section === "signin"} /><ProxySignInSettings /></div>)}
          {panel("services", <ServicesSettings active={section === "services"} />)}
          {panel("storage", <div className="space-y-6"><BackupsOnDevice /><div id="secondary-copies"><SecondaryCopies active={section === "storage"} initialTenant={copyTenant} /></div><AzureSettingsSync active={section === "storage"} initialTenant={hash === "#azure-settings-sync" ? searchParams.get("tenant") : null} /><SharedAdministration /><RestoreWrites active={section === "storage"} /></div>)}
          {/* Only the preferences card loads again after an import, so a Backup Reader draft stays. */}
          {panel("background", <div className="space-y-6"><BackgroundAndRetention key={reloads.background ?? 0} /><BackupReaderSettings /></div>)}
          {panel("notifications", <NotificationSettings />)}
          {panel("branding", <PdfBrandingSettings />)}
          {panel("transfer", <SettingsTransfer active={section === "transfer"} onApplied={reloadApplied} />)}
          {panel("updates", <Updates />)}
          {panel("appearance", <AppearanceSettings />)}
          {panel("about", <About active={section === "about"} />)}
        </div>
      </div>
    </div>
  )
}
