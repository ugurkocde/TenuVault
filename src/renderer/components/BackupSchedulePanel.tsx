import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLanguage, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { AlertCircle, CalendarClock, CheckCircle2, Cloud, Database, HardDrive, Info, Layers, Loader2, Monitor, ShieldAlert } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import type { Tenant } from "~/contexts/TenantContext"
import { storageLabel } from "~/lib/storage-label"
import type { AppPreferences, BackupReaderState, BackupSettings, ScheduleInput } from "../../shared/ipc"
import { LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { effectiveSchedule, isCommunitySchedule, normalizeSchedule, sameRecurrence, upcomingSlots } from "../../shared/schedule-slots"
import { allows, effectiveRetentionDays } from "../../shared/plans"
import { retentionTierSummary } from "../lib/retention-text"
import { bridge } from "../lib/bridge"
import { useCloudBackup } from "../lib/cloud-backup"
import { tenantLicense, tenantPlan, useLicense } from "../lib/license"
import { describeCloudSchedule, describeRecurrence, describeSchedule, formatWhen, useRefusals, useSchedules, weekdayName } from "../lib/schedules"
import { retireFirstBackupHero } from "~/components/dashboard/first-backup-hero"
import { requiresScheduleUpgrade, scheduleDraft, validateScheduleDraft } from "../lib/schedule-draft"
import { settingsHref } from "../lib/settings-section"
import { scheduledIdentity } from "../lib/backup-reader-view"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { useConfirm } from "~/components/ConfirmDialog"
import { savedAzureStorage, localSwitchConfirmation, type StorageChoice } from "../lib/storage"
import { toast } from "../lib/toast"
import { weeklyScheduleNote } from "../lib/plan-notes"
import { PlanBadge, UpgradeNote } from "./UpgradeNote"
import { ServiceBackupNotice } from "./ServiceBackupNotice"
import { BackupScopePicker } from "./BackupScopePicker"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { ScheduleFields } from "./ScheduleFields"
import { CloudBackupSettings } from "./CloudBackupSettings"
import { StorageChooser, type StorageChooserDraft } from "./StorageChooser"
import { BackupScopeSummary, type ScopeContext } from "./BackupScopeSummary"
import { DEFAULT_SELECTION, type ServiceSelection } from "../../shared/services/modules"
import { includedTypes, normalizeScope, presetOf, type BackupScope } from "../../shared/intune/scope"
import { connectionNeedsMethod, type TenantConnection } from "../../shared/tenant-connection"

const REFUSALS_SHOWN = 5

interface BackupSchedulePanelProps {
  openCloudSetup?: boolean
  tenantId: string
  tenantName: string
  /** The tenant profile, for its storage choice and cloud status reads. */
  tenant?: Tenant | null
  /** Persists a new storage choice on the tenant profile (the page owns tenant state). */
  onStorageChange?: (tenant: Tenant, choice: StorageChoice) => void
}

/** Automatic backups for one tenant, run by TenuVault itself (window or tray). */
const drafts = new Map<string, ScheduleInput>()

export function BackupSchedulePanel(props: BackupSchedulePanelProps) {
  return <TenantSchedule key={props.tenantId.toLowerCase()} {...props} />
}

function RunTimes({ runs, timeZone }: { runs: Date[]; timeZone?: string }) {
  return <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
    {runs.map(run => <li key={run.toISOString()}>{formatWhen(run.toISOString(), timeZone, false)}</li>)}
  </ul>
}

function ScheduleCaption({ text }: { text: string }) {
  const [caption, setCaption] = useState({ text, previous: "" })
  if (caption.text !== text) setCaption({ text, previous: caption.text })
  return <span className="grid min-w-0 text-sm text-gray-500">
    <span key={caption.text} className="schedule-caption-in col-start-1 row-start-1">{caption.text}</span>
    {caption.previous && <span key={`previous-${caption.previous}`} aria-hidden="true"
      className="schedule-caption-out h-0 overflow-visible col-start-1 row-start-1">{caption.previous}</span>}
  </span>
}

function TenantSchedule({ tenantId, tenantName, tenant: tenantProp, onStorageChange, openCloudSetup }: BackupSchedulePanelProps) {
  const ui = useUiText()
  const { confirm, confirmDialog } = useConfirm()
  const tenant = tenantProp ?? null
  const denied = useTenantAccess(tenantId).reason("backup.run")
  const cloud = useCloudBackup(tenant, tenantId)
  const [scopeVersion, setScopeVersion] = useState(0)
  const [syncNotice, setSyncNotice] = useState<"member" | "damaged" | "replaced">()
  const joinedProfile = !!syncNotice
  const account = tenant?.resources?.storageAccountName
  useEffect(() => {
    let current = true
    setSyncNotice(undefined)
    if (!account || account.startsWith(LOCAL_STORAGE_PREFIX)) return
    void bridge.settingsTransfer?.azureStatus?.(tenantId).then(status => {
      if (current && status.account === account && status.enabled && !status.owner) {
        setSyncNotice(status.problem === "damaged" || status.problem === "replaced" ? status.problem : "member")
      }
    }).catch(() => undefined)
    return () => { current = false }
  }, [tenantId, account])
  const [runnerChoice, setRunnerChoice] = useState<"computer" | "azure" | null>(null)
  const runnerKind = runnerChoice ?? (openCloudSetup || cloud.config?.linked ? "azure" : "computer")
  const { schedules, error: schedulesError, loading: schedulesLoading, reload: reloadSchedules } = useSchedules()
  const { status } = useLicense()
  const license = tenantLicense(status, tenantId)
  const plan = tenantPlan(license)
  const planKnown = plan !== null
  // Community schedules weekly backups only and keeps 30 days of history.
  const community = plan === "community"
  const current = schedules.find((s) => s.tenantId === tenantId.toLowerCase())
  const { refusals, error: refusalsError } = useRefusals(tenantId)
  const [edited, setEdited] = useState(() => drafts.get(tenantId))
  // Show the weekly fallback without rewriting the saved Pro recurrence on pause or resume.
  const displayed = useMemo(() => community && current?.fallbackWeekday !== undefined
    ? { tenantId, enabled: current.enabled, ...effectiveSchedule(current) } : current, [community, current, tenantId])
  const draft = useMemo(() => {
    const saved = edited ?? displayed ?? scheduleDraft(tenantId, planKnown && !community ? "daily" : "weekly")
    // Joining from Settings can leave an older, unsaved draft in memory.
    return joinedProfile && !current?.enabled ? { ...saved, enabled: false } : saved
  }, [edited, displayed, tenantId, planKnown, community, joinedProfile, current?.enabled])
  const { enabled } = draft
  const checked = useMemo(() => validateScheduleDraft(draft), [draft])
  const [saving, setSaving] = useState(false)
  const [prefs, setPrefs] = useState<AppPreferences | null>(null)
  const tierSummary = prefs && retentionTierSummary(effectiveRetentionDays(prefs.retentionDays, plan), prefs)
  const [prefsError, setPrefsError] = useState<string | null>(null)
  const [prefsSaveError, setPrefsSaveError] = useState<string | null>(null)
  const [runner, setRunner] = useState<{ active: boolean } | null>(null)
  const [readerState, setReaderState] = useState<BackupReaderState | null>(null)
  const [connection, setConnection] = useState<TenantConnection | null>(null)
  const [attempted, setAttempted] = useState(false)
  const keepSaved = current && (!enabled || (checked.schedule && displayed && sameRecurrence(checked.schedule, displayed)))
  const showUpgradeNote = !keepSaved && requiresScheduleUpgrade(plan, draft)
  const updateDraft = (changes: Partial<ScheduleInput>) => {
    const next = { ...draft, ...changes }
    drafts.set(tenantId, next)
    setEdited(next)
  }

  const loadPrefs = () => {
    setPrefsError(null)
    bridge.preferences.get().then(setPrefs, (error: unknown) => setPrefsError(error instanceof Error ? error.message : String(error)))
  }
  useEffect(loadPrefs, [])
  const hasEnabledSchedule = schedules.some(schedule => schedule.enabled)
  useEffect(() => {
    let current = true
    void bridge.backgroundLaunch.status().then(status => { if (current) setRunner(status) }).catch(() => undefined)
    return () => { current = false }
  }, [hasEnabledSchedule])
  useEffect(() => void bridge.backupReader.status(tenantId).then(setReaderState).catch(() => undefined), [tenantId])
  useEffect(() => {
    let active = true
    const load = () => {
      const fetchConnection = bridge.auth?.connection
      if (!fetchConnection) return
      void fetchConnection(tenantId).then(
        (value) => { if (active) setConnection(value) },
        () => { if (active) setConnection(null) },
      )
    }
    load()
    const unsubscribe = bridge.auth?.onAccountsChanged?.((changed) => {
      if (changed.toLowerCase() === tenantId.toLowerCase()) load()
    })
    return () => { active = false; unsubscribe?.() }
  }, [tenantId])
  const dirty = enabled !== (current?.enabled ?? false) ||
    (enabled && (!checked.schedule || !displayed || !sameRecurrence(checked.schedule, displayed)))

  const save = () => {
    if (showUpgradeNote) return
    const input = keepSaved ? { ...normalizeSchedule(current), enabled } : checked.schedule
    if (!input) {
      setAttempted(true)
      return
    }
    return saveSchedule(input)
  }

  const saveSchedule = async (input: ScheduleInput) => {
    setAttempted(false)
    setSaving(true)
    try {
      await bridge.schedules.set(input)
      if (input.enabled) retireFirstBackupHero(tenantId)
      drafts.delete(tenantId)
      setEdited(undefined)
      toast(input.enabled ? ui("settings.scheduleSaved") : ui("settings.automaticBackupsPaused"), "success")
    } catch (error) {
      if (!showFeaturePlanError(error)) toast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      setSaving(false)
    }
  }

  const setPreference = async (changes: Partial<AppPreferences>) => {
    setPrefsSaveError(null)
    try {
      setPrefs(await bridge.preferences.set(changes))
    } catch (error) {
      setPrefsSaveError(error instanceof Error ? error.message : String(error))
    }
  }

  const weeklyMessage = weeklyScheduleNote(plan, !!(current?.enabled && isCommunitySchedule(current)) || (enabled && isCommunitySchedule(draft)))
  const azureBlocked = !!(community && tenant?.resources?.storageAccountName && !tenant.resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX))
  const azurePaused = current?.enabled && azureBlocked
  // i18n-ignore: compared with the reason the main process stores
  const needsMethod = connectionNeedsMethod(connection) || Boolean(current?.pausedReason?.includes("Choose a sign-in method"))
  const otherPaused = !azurePaused && Boolean(current?.enabled && current.pausedReason)
  const effective = useMemo(() => current?.enabled && !azurePaused && !otherPaused ? effectiveSchedule(current) : null, [current, azurePaused, otherPaused])
  const fallbackWeekday = community && effective ? current?.fallbackWeekday : undefined
  const nextComputerRuns = useMemo(() => effective && current?.nextRunAt ? upcomingSlots(effective, new Date(), 3) : [], [effective, current?.nextRunAt])
  const preview = dirty && enabled && planKnown && !azureBlocked && !otherPaused && !needsMethod &&
    checked.schedule && !requiresScheduleUpgrade(plan, checked.schedule) ? checked.schedule : null
  const draftRuns = useMemo(() => preview ? upcomingSlots(preview, new Date(), 3) : [], [preview])
  const runs = dirty ? draftRuns : effective && !needsMethod ? nextComputerRuns : []
  const caption = enabled ? checked.schedule && describeRecurrence(checked.schedule) : current && describeRecurrence(current)
  const bothRunners = !!(effective && cloud.config?.linked)

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      {confirmDialog}
      <div className="space-y-4 lg:col-span-2">
      <ServiceBackupNotice tenantId={tenantId} />
      <TenantStorageSettings tenant={tenant} tenantName={tenantName} prefs={prefs} tierSummary={tierSummary} community={community} onStorageChange={onStorageChange} cloudOnly={!!cloud.config?.linked && !current?.enabled} />
      <BackupScopeSettings tenantId={tenantId} tenantName={tenantName} hasCloud={!!cloud.config} onSaved={() => setScopeVersion((version) => version + 1)} />
      <div className="space-y-4 rounded-3xl bg-white px-6 py-5 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="flex items-center gap-3">
          <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
            <CalendarClock className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-base font-medium text-gray-900">{ui("settings.3AutomaticBackups")}</h2>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" role="radiogroup" aria-label={ui("settings.whereAutomaticBackupsRun")}>
          <button
            type="button"
            role="radio"
            aria-checked={runnerKind === "computer"}
            onClick={() => setRunnerChoice("computer")}
            className={`flex items-start gap-3 rounded-3xl border-2 p-4 text-left ${runnerKind === "computer" ? "border-coral-500 bg-coral-500/10" : "border-gray-200 bg-white"}`}
          >
            <Monitor className="mt-0.5 h-5 w-5 flex-shrink-0" aria-hidden="true" />
            <span>
              <span className="block font-medium text-gray-900">{ui("settings.onThisComputer")}</span>
              <span className="block text-xs text-gray-500">
                {ui("settings.tenuvaultRunsTheBackupItself")}
                {current?.enabled ? ` ${describeSchedule(current)}.` : ""}
              </span>
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={runnerKind === "azure"}
            onClick={() => setRunnerChoice("azure")}
            className={`flex items-start gap-3 rounded-3xl border-2 p-4 text-left ${runnerKind === "azure" ? "border-coral-500 bg-coral-500/10" : "border-gray-200 bg-white"}`}
          >
            <Cloud className="mt-0.5 h-5 w-5 flex-shrink-0" aria-hidden="true" />
            <span>
              <span className="flex items-center gap-2 font-medium text-gray-900">{ui("settings.inAzureNoComputerNeeded")}{plan !== null && !allows(plan, "azureStorage") && <PlanBadge feature="azureStorage" />}</span>
              <span className="block text-xs text-gray-500">
                {ui("settings.aRunbookInYourOwn")}
                {cloud.config ? ` ${describeCloudSchedule(cloud.config)}.` : <>{" "}{ui("settings.needsProOrMspAnd")}</>}
              </span>
            </span>
          </button>
        </div>

        {joinedProfile && <NoticeCard summary={ui(syncNotice === "damaged" ? "azureSync.damaged" : syncNotice === "replaced" ? "azureSync.replaced" : "azureSync.member")}
          action={<Link to={settingsHref("storage") + "&tenant=" + encodeURIComponent(tenantId) + "#azure-settings-sync"} className={noticeActionClass}>{ui("azureSync.title")}</Link>} />}
        {current?.pausedAfterSyncRemoval && !current.enabled && <NoticeCard tone="warning" summary={ui("common.pausedAfterSyncRemoval")}
          action={<Button variant="outline" size="sm" disabled={saving || schedulesLoading || !!schedulesError}
            onClick={() => void saveSchedule({ ...normalizeSchedule(current), enabled: false })}>{ui("settings.keepOff")}</Button>} />}
        {bothRunners && cloud.config && <NoticeCard tone="warning" summary={ui("settings.bothBackupRunnersAreOn")}
          details={ui("settings.thisComputerComputerScheduleAnd", { computerSchedule: describeSchedule(current!), azureSchedule: describeCloudSchedule(cloud.config) })} />}

        {runnerKind === "azure" ? (
          <CloudBackupSettings tenant={tenant} plan={plan} auditLog={license?.auditLog} cloud={cloud} scopeVersion={scopeVersion} />
        ) : (
        <>

        {fallbackWeekday !== undefined && current && <NoticeCard summary={ui("settings.runsWeeklyOnWeekdayAt", { weekday: weekdayName(fallbackWeekday), time: current.time })} />}
        {otherPaused && current?.pausedReason && (
          <NoticeCard
            tone="warning"
            summary={uiKnown(current.pausedReason)}
            details={ui("settings.yourExistingBackupsStayIntact")}
            action={
              <Link to={settingsHref("signin", `sign-in-${tenantId.toLowerCase()}`)} className={noticeActionClass}>
                {ui("common.chooseASignInMethod")}
              </Link>
            }
          />
        )}
        {current?.enabled && community && tenant?.resources?.storageAccountName && !tenant.resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && (
          <NoticeCard summary={ui("settings.pausedAzureStorageNeedsPro")} action={<Button disabled={saving || !onStorageChange || !tenant?.credentials} onClick={async () => {
              if (!tenant?.credentials || !onStorageChange || !await confirm(localSwitchConfirmation())) return
              setSaving(true)
              try {
                onStorageChange(tenant, { kind: "local" })
                drafts.delete(tenantId)
                setEdited(undefined)
                reloadSchedules()
                toast(ui("settings.weeklyLocalBackupsEnabled"), "success")
              } catch (error) { toast(error instanceof Error ? error.message : String(error), "error") }
              finally { setSaving(false) }
            }}>{ui("settings.switchToWeeklyLocalBackups")}</Button>} />
        )}
        {schedulesError && <NoticeCard tone="error" summary={ui("settings.couldNotLoadTheSaved")}
          details={ui("settings.errorSavingIsPausedTo", { error: uiKnown(schedulesError) })}
          action={<Button variant="outline" size="sm" onClick={reloadSchedules}>{ui("common.tryAgain")}</Button>} />}

        <label className="flex items-center gap-3 text-sm text-gray-800">
          <input type="checkbox" className="h-4 w-4" checked={enabled} title={denied} disabled={!!denied || saving || (joinedProfile && !enabled)} onChange={event => updateDraft({ enabled: event.target.checked })} />
          {ui("settings.backUpTenantNameAutomatically", { tenantName })}
        </label>

        {denied && <p role="status">{denied}</p>}
        {enabled && <fieldset disabled={!!denied || saving} className="min-w-0">
          <ScheduleFields id="schedule" draft={draft} onChange={updateDraft} community={community} allowBlackout attempted={attempted}
            planMessage={!planKnown ? license ? ui("settings.planNotVerified") : ui("settings.checkingPlan") : undefined} />
        </fieldset>}

        <div className="space-y-2 border-t border-gray-100 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={!!denied || !dirty || (joinedProfile && enabled) || showUpgradeNote || saving || schedulesLoading || !!schedulesError || (enabled && !planKnown && !!checked.schedule && !isCommunitySchedule(checked.schedule))} onClick={() => void save()}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {ui("common.save")}
            </Button>
            <ScheduleCaption text={caption ?? ""} />
            {attempted && enabled && checked.error && <p id="schedule-validation" role="alert" className="text-sm text-red-600">{uiKnown(checked.error)}</p>}
          </div>
          {showUpgradeNote && <UpgradeNote feature="dailySchedule" tenantId={tenantId} />}
          {!showUpgradeNote && runs.length > 0 && <div className="rounded-2xl bg-gray-50 px-4 py-3 text-xs text-gray-700">
            <p className="font-medium text-gray-900">{dirty ? ui("settings.nextRunsPreview") : ui("settings.nextRuns")}</p>
            <RunTimes runs={runs} timeZone={(preview ?? effective)?.timeZone} />
          </div>}
          {effective && runner && <p className="text-xs text-gray-500">{runner.active
            ? ui("settings.runsOnThisComputerAlso")
            : ui("settings.runsWhileTenuvaultIsRunning")}</p>}
        </div>

        {!showUpgradeNote && weeklyMessage && <p className="text-sm text-gray-500">{weeklyMessage}</p>}

        {license && !tenantPlan(license) && <NoticeCard summary={ui("settings.automaticBackupsNeedAnActive")}
          action={<Link to="/license" className={noticeActionClass}>{ui("settings.openLicense")}</Link>} />}

        <div className="flex gap-3 rounded-3xl bg-gray-50 px-5 py-4 text-sm text-gray-700">
          <Info className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <p>
            {runner?.active
              ? ui("settings.onThisComputerMissedBackups")
              : ui("settings.onThisComputerMissedBackupsRun")}{" "}{ui("settings.schedulesUseTheTimeZone")}
          </p>
        </div>
        <div className="space-y-2 border-t border-gray-100 pt-5 text-sm text-gray-700">
          <h3 className="font-medium text-gray-900">{ui("settings.signInAtNight")}</h3>
          <p>
            {scheduledIdentity(readerState?.reader ?? null) === "reader"
              ? ui("settings.scheduledBackupsOnThisComputerUse")
              : ui("settings.scheduledBackupsOnThisComputer")}{" "}
            <Link to={settingsHref("background")} className="font-medium underline">{ui("settings.backupReaderSettings")}</Link>
          </p>
        </div>
        <div className="space-y-2 border-t border-gray-100 pt-5 text-sm text-gray-700">
          <h3 className="font-medium text-gray-900">{ui("settings.backgroundBackups")}</h3>
          <Link to={settingsHref("background")} className="font-medium underline">{ui("settings.settingsBackgroundBackups")}</Link>
          {prefs && <>
            <p className="text-xs text-gray-500">{ui("settings.savedAutomaticallyForAllTenants")}</p>
            <label className="flex items-center gap-3">
              <input type="checkbox" className="h-4 w-4" checked={prefs.startAtLogin} onChange={(e) => void setPreference({ startAtLogin: e.target.checked })} />
              {ui("settings.startTenuvaultInTheTray")}
            </label>
            <label className="flex items-center gap-3">
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={prefs.keepRunningInTray}
                onChange={(e) => void setPreference({ keepRunningInTray: e.target.checked })}
              />
              {ui("settings.keepRunningInTheTray")}
            </label>
            {prefsSaveError && <p role="alert" className="text-xs text-red-600">{ui("settings.couldNotSaveTheBackground", { error: uiKnown(prefsSaveError) })}</p>}
          </>}
          {prefsError && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="text-xs text-red-600">{ui("settings.couldNotLoadTheBackground", { error: uiKnown(prefsError) })}</p>
              <Button variant="outline" size="sm" onClick={loadPrefs}>{ui("common.tryAgain")}</Button>
            </div>
          )}
        </div>
        </>
        )}
      </div>
      </div>

      <div className="space-y-5 self-start rounded-3xl bg-white p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <h3 className="text-xl font-medium tracking-tight text-gray-900">{ui("common.status")}</h3>
        <dl className="space-y-4 text-sm">
          <div>
            <dt className="text-xs text-gray-500">{ui("settings.scheduledBackupsRunAs")}</dt>
            <dd className="mt-0.5 text-base text-gray-900">
              {needsMethod ? (
                <Link to={settingsHref("signin", `sign-in-${tenantId.toLowerCase()}`)} className="underline decoration-gray-400 underline-offset-4 hover:text-gray-700">
                  {ui("common.chooseASignInMethod")}
                </Link>
              ) : scheduledIdentity(readerState?.reader ?? null) === "reader" ? (
                <>
                  {ui("settings.backupReaderReadOnly")}
                  <span className="block text-xs text-gray-500">
                    {readerState?.reader?.lastRun
                      ? ui("settings.lastRunWithTheReader", { status: uiKnown(readerState.reader.lastRun.status).toLowerCase(), lastRunAt: formatWhen(readerState.reader.lastRun.at) })
                      : ui("settings.certificateValidUntilNotAfter", { notAfter: formatWhen(readerState?.reader?.notAfter) })}{" "}
                    <Link to={settingsHref("background")} className="font-medium underline">{ui("settings.backupReaderSettings")}</Link>
                  </span>
                </>
              ) : scheduledIdentity(readerState?.reader ?? null) === "expired" ? (
                <>
                  {ui("settings.youYourSignIn")}
                  <span className="block text-xs text-gray-500">
                    <UiText id="settings.theBackupReaderCertificateExpired" components={{ a: <Link to={settingsHref("background")} className="font-medium underline" /> }} />
                  </span>
                </>
              ) : scheduledIdentity(readerState?.reader ?? null) === "waiting" ? (
                <>
                  {ui("settings.youYourSignIn")}
                  <span className="block text-xs text-gray-500">
                    <UiText id="settings.backupReaderSetupIsWaiting" components={{ a: <Link to={settingsHref("background")} className="font-medium underline" /> }} />
                  </span>
                </>
              ) : (
                <>
                  {ui("settings.youYourSignIn")}
                  {readerState?.available && (
                    <span className="block text-xs text-gray-500">
                      <UiText id="settings.ifSignInFrequencyEnds" components={{ a: <Link to={settingsHref("background")} className="font-medium underline" /> }} />
                    </span>
                  )}
                </>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">{ui("settings.nextBackup")}</dt>
            <dd className="mt-0.5 text-base text-gray-900">{azurePaused ? ui("settings.pausedAzureStorageNeedsPro") : uiKnown(current?.pausedReason) ?? formatWhen(current?.nextRunAt, effective?.timeZone)}</dd>
          </div>
          {runnerKind === "computer" && nextComputerRuns.length > 0 && <div>
            <dt className="text-xs text-gray-500">{ui("settings.upcomingBackupsOnThisComputer")}</dt>
            <dd><RunTimes runs={nextComputerRuns} timeZone={effective?.timeZone} /></dd>
          </div>}
          <div>
            <dt className="text-xs text-gray-500">{current?.lastStatus === "Cancelled" ? ui("settings.lastAutomaticBackupCancelled") : current?.lastStatus === "Failed" ? ui("common.lastAutomaticBackupAttemptFailed") : ui("settings.lastAutomaticBackup")}</dt>
            <dd className="mt-0.5 flex items-start gap-2 text-base text-gray-900">
              {current?.lastAttemptAt ? (
                <>
                  {current.lastStatus === "Completed" ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-green-600" />
                  ) : (
                    <AlertCircle className={`mt-0.5 h-4 w-4 flex-shrink-0 ${current.lastStatus === "Failed" ? "text-red-600" : "text-gray-500"}`} />
                  )}
                  <span>
                    {formatWhen(current.lastAttemptAt)}
                    {current.lastMessage && <span className="block text-xs text-gray-500">{uiKnown(current.lastMessage)}</span>}
                  </span>
                </>
              ) : (
                ui("settings.noneYet")
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">{ui("settings.backupsAreStored")}</dt>
            <dd className="mt-0.5 text-base text-gray-900">{uiKnown(storageLabel(tenant?.resources?.storageAccountName))}</dd>
          </div>
          {cloud.config && (
            <div>
              <dt className="text-xs text-gray-500">{ui("settings.cloudBackupsAzure")}</dt>
              <dd className="mt-0.5 text-base text-gray-900">
                {describeCloudSchedule(cloud.config)}
                <span className="block text-xs text-gray-500">
                  {tenant?.resources?.storageAccountName && cloud.config.storageAccount &&
                  tenant.resources.storageAccountName.toLowerCase() !== cloud.config.storageAccount.toLowerCase()
                    ? ui("settings.writesToStorageAccountNot", { storageAccount: cloud.config.storageAccount })
                    : cloud.statusError
                      ? ui("settings.lastRunCouldNotBe")
                      : cloud.status
                        ? ui("settings.lastRunLastRunAt", { lastRunAt: formatWhen(cloud.status.lastRunAt), lastMessage: uiKnown(cloud.status.lastMessage) })
                        : ui("settings.noCloudRunReportedYet")}
                </span>
              </dd>
            </div>
          )}
          {prefs && (
            <div>
              <dt className="text-xs text-gray-500">{ui("settings.keptFor")}</dt>
              <dd className="mt-0.5 text-base text-gray-900">
                {tierSummary ?? (community
                  ? ui("settings.countDaysCommunity", { count: effectiveRetentionDays(prefs.retentionDays, "community") })
                  : prefs.retentionDays === 0 ? ui("settings.forever") : ui("settings.countDaysChangeInSettings", { count: prefs.retentionDays }))}
              </dd>
            </div>
          )}
          {refusalsError && <p role="alert" className="text-xs text-red-600">{ui("settings.couldNotLoadTheRefused", { error: uiKnown(refusalsError) })}</p>}
          {refusals.length > 0 && (
            <div>
              <dt className="text-xs text-gray-500">{ui("settings.backupsThatDidNotRun")}</dt>
              <dd>
                <ul className="mt-1 space-y-2">
                  {refusals.slice(0, REFUSALS_SHOWN).map((refusal) => (
                    <li key={`${refusal.at}-${refusal.trigger}`} className="flex items-start gap-2 text-gray-900">
                      <ShieldAlert className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600" />
                      <span>
                        {refusal.trigger === "tray" ? ui("settings.whenFromTheTray", { when: formatWhen(refusal.at) }) : ui("settings.whenScheduled", { when: formatWhen(refusal.at) })}
                        <span className="block text-xs text-gray-500">{uiKnown(refusal.reason)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
                {refusals.length > REFUSALS_SHOWN && (
                  <p className="mt-1 text-xs text-gray-500">{ui("settings.andCountEarlier", { count: refusals.length - REFUSALS_SHOWN })}</p>
                )}
              </dd>
            </div>
          )}
        </dl>
      </div>
    </div>
  )
}

function scopeText(scope: BackupScope, selection: ServiceSelection): string {
  const preset = presetOf(scope)
  if (preset === "everything") return uiText("settings.everything")
  if (preset === "policies") return uiText("settings.everythingExceptApps")
  return uiText("settings.chosenOfTotalTypes", { chosen: includedTypes(scope, selection).length, total: includedTypes({ excluded: [] }, selection).length })
}

/** What the tenant backs up automatically, and the starting point of manual backups. */
function BackupScopeSettings({ tenantId, tenantName, hasCloud, onSaved }: BackupSchedulePanelProps & { hasCloud?: boolean; onSaved?: () => void }) {
  const ui = useUiText()
  const [saved, setSaved] = useState<BackupScope | null>(null)
  const [isSaved, setIsSaved] = useState(false)
  const [selection, setSelection] = useState<ServiceSelection>(DEFAULT_SELECTION)
  const [readerCoverage, setReaderCoverage] = useState<ScopeContext["readerCoverage"]>()
  const [scopeVersion, setScopeVersion] = useState<string>()
  const [scope, setScope] = useState<BackupScope | null>(null)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const scopeDenied = useTenantAccess(tenantId).reason("config.edit")
  const [editingScope, setEditingScope] = useState(false)

  const load = () => {
    setLoadError(null)
    bridge.backups.scope(tenantId).then((setting) => {
      setSelection(setting.selection ?? DEFAULT_SELECTION)
      setReaderCoverage(setting.readerCoverage)
      setScopeVersion(setting.scopeVersion)
      setSaved(setting.scope)
      setScope(setting.scope)
      setIsSaved(setting.saved)
    }, (error: unknown) => setLoadError(error instanceof Error ? error.message : String(error)))
  }
  useEffect(load, [tenantId])

  if (!scope || !saved) {
    if (!loadError) return null
    return (
      <div className="space-y-3 rounded-3xl bg-white px-6 py-4 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <h2 className="text-base font-medium text-gray-900">{ui("settings.2WhatToBackUp")}</h2>
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-red-600">{ui("settings.couldNotLoadWhatTenant", { tenantName, error: uiKnown(loadError) })}</p>
          <Button variant="outline" size="sm" onClick={load}>{ui("common.tryAgain")}</Button>
        </div>
      </div>
    )
  }
  const dirty = normalizeScope(scope).excluded.join() !== normalizeScope(saved).excluded.join()
  const empty = includedTypes(scope, selection).length === 0

  const save = async () => {
    setSaving(true)
    try {
      const setting = await bridge.backups.setScope(tenantId, scope, scopeVersion)
      setScopeVersion(setting.scopeVersion)
      setSaved(setting.scope)
      setScope(setting.scope)
      setIsSaved(true)
      setEditingScope(false)
      onSaved?.()
      toast(
        hasCloud
          ? ui("settings.tenantNameNowBacksUp", { tenantName, scope: scopeText(setting.scope, selection).toLocaleLowerCase(uiLanguage()) })
          : ui("settings.tenantNameNowBacksUpScope", { tenantName, scope: scopeText(setting.scope, selection).toLocaleLowerCase(uiLanguage()) }),
        "success",
      )
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="rounded-3xl bg-white px-6 py-4 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
          <Layers className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-medium text-gray-900">{ui("settings.2WhatToBackUp")}</h2>
          <p className="truncate text-sm text-gray-500">
            {isSaved
              ? ui("settings.scopeUsedByBackupsOn", { scope: scopeText(saved, selection) })
              : ui("settings.scopeDefaultUsedByBackups", { scope: scopeText(saved, selection) })}
          </p>
        </div>
        {!editingScope && (
          <Button variant="outline" size="sm" title={scopeDenied} disabled={!!scopeDenied} onClick={() => setEditingScope(true)}>{ui("common.edit")}</Button>
        )}
      </div>
      {!editingScope && <div className="mt-3"><BackupScopeSummary selection={selection} value={saved} tenantId={tenantId} readerCoverage={readerCoverage} /></div>}
      {editingScope && (
        <div className="mt-4 space-y-4 border-t border-gray-100 pt-4">
          <p className="text-sm text-gray-500">
            {ui("settings.usedByBackupsOnThis")}
          </p>
          <BackupScopePicker tenantId={tenantId} readerCoverage={readerCoverage} selection={selection} value={scope} onChange={setScope} disabled={saving} />
          <div className="flex items-center gap-3">
            <Button disabled={!!scopeDenied || !dirty || empty || saving} onClick={() => void save()}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {ui("common.save")}
            </Button>
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => { setScope(saved); setEditingScope(false); load() }}>{ui("common.done")}</Button>
            {empty && <span className="text-sm text-red-600">{ui("common.chooseAtLeastOneType")}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

function retentionText(retentionDays: number, community: boolean, nextDesktopBackup: boolean): string {
  if (community) {
    const count = effectiveRetentionDays(retentionDays, "community")
    return nextDesktopBackup
      ? uiText("settings.keptForCountDaysCommunity", { count })
      : uiText("settings.keptForCountDaysCommunity2", { count })
  }
  if (retentionDays === 0) {
    return nextDesktopBackup
      ? uiText("settings.keptForForeverAppliedOn")
      : uiText("settings.keptForForever")
  }
  return nextDesktopBackup
    ? uiText("settings.keptForCountDaysApplied", { count: retentionDays })
    : uiText("settings.keptForCountDays", { count: retentionDays })
}

/** The tenant's storage choice, edited here and in Settings through the same chooser. */
function TenantStorageSettings({ tenant, tenantName, prefs, tierSummary, community, onStorageChange, cloudOnly }: { tenant: Tenant | null; tenantName: string; prefs: AppPreferences | null; tierSummary: string | null; community: boolean; onStorageChange?: (tenant: Tenant, choice: StorageChoice) => void; cloudOnly?: boolean }) {
  const ui = useUiText()
  const { confirm, confirmDialog } = useConfirm()
  const [editing, setEditing] = useState(false)
  const [choice, setChoice] = useState<StorageChoice | null>(null)
  const [draft, setDraft] = useState<StorageChooserDraft | null>(null)
  const [settings, setSettings] = useState<BackupSettings | null>(null)
  const { reason } = useTenantAccess(tenant?.credentials?.tenantId)
  const [exporting, setExporting] = useState(false)
  const saveRecoveryKey = async () => {
    setExporting(true)
    try {
      const result = await bridge.backups.exportRecoveryKey()
      if (result.saved) {
        setSettings(await bridge.backups.settings())
        toast(ui("settings.recoveryKeySavedMoveIt"), "success")
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      setExporting(false)
    }
  }

  useEffect(() => {
    void bridge.backups.settings().then(setSettings).catch(() => undefined)
  }, [])

  const account = tenant?.resources?.storageAccountName ?? ""
  const local = !account || account.startsWith(LOCAL_STORAGE_PREFIX)
  const current: StorageChoice | undefined = !account
    ? undefined
    : local
      ? { kind: "local" }
      : {
          kind: "azure",
          storageAccountName: account,
          subscriptionId: tenant?.resources?.subscriptionId ?? "",
          resourceGroupName: tenant?.resources?.resourceGroupName ?? "",
          location: tenant?.resources?.resourceGroupLocation ?? "",
        }

  const save = async () => {
    if (!tenant?.credentials || !choice || !onStorageChange) return
    if (choice.kind === "local" && !local && !await confirm(localSwitchConfirmation())) return
    onStorageChange(tenant, choice)
    toast(choice.kind === "local"
      ? ui("settings.backupsForTenantNameNow", { tenantName })
      : ui("settings.backupsForTenantNameNowGo", { tenantName, storageAccountName: choice.storageAccountName }), "success")
    setDraft(null)
    setEditing(false)
  }

  return (
    <div className="rounded-3xl bg-white px-6 py-4 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      {confirmDialog}
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
          <Database className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-base font-medium text-gray-900">
            {ui("settings.1BackupStorage")}
            <span className="flex items-center gap-1.5 text-sm font-normal text-gray-700">
              {local ? <HardDrive className="h-4 w-4 flex-shrink-0" aria-hidden="true" /> : <Cloud className="h-4 w-4 flex-shrink-0" aria-hidden="true" />}
              {uiKnown(storageLabel(account || undefined))}
            </span>
          </h2>
          <p className="text-xs break-words text-gray-500">
            {!local
              ? tenant?.resources?.resourceGroupName
                ? ui("settings.backupsForTenantNameGo", { tenantName, resourceGroup: tenant.resources.resourceGroupName })
                : ui("settings.backupsForTenantNameGoTo", { tenantName })
              : !settings
                ? ui("settings.backupsForTenantNameGoToThe", { tenantName })
                : settings.recoveryExported
                  ? ui("settings.backupsForTenantNameGoToFolder", { tenantName, folder: settings.localFolder, fingerprint: settings.keyFingerprint })
                  : ui("settings.backupsForTenantNameGoToFolder2", { tenantName, folder: settings.localFolder })}
            {prefs && ` ${retentionText(prefs.retentionDays, community, !!cloudOnly && !local)}`}
            {tierSummary && ` ${ui("settings.monthlyAndYearlyCopiesStay")}`}
            {" "}{ui("settings.backupsNeverGoToA")}
          </p>
        </div>
        <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2">
          {local && tenant && savedAzureStorage(tenant) && <Button variant="outline" size="sm" title={reason("config.edit")} disabled={!!reason("config.edit") || !onStorageChange} onClick={() => onStorageChange?.(tenant, savedAzureStorage(tenant)!)}>{ui("settings.switchBackToSavedAzure")}</Button>}
          <Button variant="outline" size="sm" title={reason("config.edit")} disabled={!!reason("config.edit") || !tenant?.credentials || !onStorageChange} onClick={() => { setChoice(null); setEditing(true) }}>
            {ui("settings.changeStorage")}
          </Button>
          <Link to={settingsHref("storage")} className="inline-flex items-center rounded-full px-2 py-1.5 text-xs font-medium underline">
            {ui("settings.folderAndRecoveryKey")}
          </Link>
        </div>
      </div>
      {local && settings && !settings.recoveryExported && <NoticeCard className="mt-3" tone="warning"
        summary={ui("settings.recoveryKeyKeyFingerprintHas", { keyFingerprint: settings.keyFingerprint })}
        action={<Button variant="outline" size="sm" title={reason("recovery.key")} disabled={!!reason("recovery.key") || exporting} onClick={() => void saveRecoveryKey()}>{ui("settings.saveRecoveryKey")}</Button>} />}
      {community && local && <div className="mt-3"><UpgradeNote feature="azureStorage" /></div>}

      <Dialog open={editing} onOpenChange={(open) => { if (!open) { setDraft(null); setEditing(false) } }}>
        <DialogContent className="sm:max-w-[620px]">
          <DialogHeader>
            <DialogTitle>{ui("settings.backupStorageForTenantName", { tenantName })}</DialogTitle>
            <DialogDescription>
              {ui("settings.newBackupsGoToThe")}
            </DialogDescription>
          </DialogHeader>
          {tenant?.credentials && (
            <StorageChooser
              tenantId={tenant.credentials.tenantId}
              clientId={tenant.credentials.appId}
              initial={current}
              savedAzure={savedAzureStorage(tenant)}
              initialDraft={draft ?? undefined}
              onChange={setChoice}
              onDraftChange={setDraft}
            />
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setDraft(null); setEditing(false) }}>{ui("common.cancel")}</Button>
            <Button disabled={!!reason("config.edit") || !choice} onClick={save}>{ui("common.save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
