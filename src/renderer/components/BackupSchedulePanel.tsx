import { OTHER_SCHEDULE_OWNER, scheduleOwnerHelp, SHARED_ACCESS_PAUSE } from "../../shared/hosted-settings"
import { useHostedSetup, waitingForSharedAccess } from "./SharedSetupNotice"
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
import { allows, COMMUNITY_RETENTION_DAYS } from "../../shared/plans"
import { bridge } from "../lib/bridge"
import { useCloudBackup } from "../lib/cloud-backup"
import { tenantLicense, tenantPlan, useLicense } from "../lib/license"
import { describeCloudSchedule, describeRecurrence, describeSchedule, formatWhen, useRefusals, useSchedules, WEEKDAYS } from "../lib/schedules"
import { retireFirstBackupHero } from "~/components/dashboard/first-backup-hero"
import { requiresScheduleUpgrade, scheduleDraft, validateScheduleDraft } from "../lib/schedule-draft"
import { settingsHref } from "../lib/settings-section"
import { scheduledIdentity } from "../lib/backup-reader-view"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { useConfirm } from "~/components/ConfirmDialog"
import { savedAzureStorage, LOCAL_SWITCH_CONFIRMATION, type StorageChoice } from "../lib/storage"
import { toast } from "../lib/toast"
import { weeklyScheduleNote } from "../lib/plan-notes"
import { PlanBadge, UpgradeNote } from "./UpgradeNote"
import { ServiceBackupNotice } from "./ServiceBackupNotice"
import { BackupScopePicker } from "./BackupScopePicker"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { ScheduleFields } from "./ScheduleFields"
import { CloudBackupSettings } from "./CloudBackupSettings"
import { StorageChooser, type StorageChooserDraft } from "./StorageChooser"
import { DEFAULT_SELECTION, type ServiceSelection } from "../../shared/services/modules"
import { describeScope, includedTypes, normalizeScope, type BackupScope } from "../../shared/intune/scope"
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
  const { confirm, confirmDialog } = useConfirm()
  const tenant = tenantProp ?? null
  const cloud = useCloudBackup(tenant, tenantId)
  const sharedSetup = useHostedSetup(tenantId)
  const waiting = waitingForSharedAccess(sharedSetup)
  const ownedElsewhere = !sharedSetup?.alternate && !!sharedSetup?.otherScheduleOwnerSince
  const [scopeVersion, setScopeVersion] = useState(0)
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
  const draft = useMemo(() => edited ?? displayed ?? scheduleDraft(tenantId, planKnown && !community ? "daily" : "weekly"),
    [edited, displayed, tenantId, planKnown, community])
  const { enabled } = draft
  const checked = useMemo(() => validateScheduleDraft(draft), [draft])
  const [saving, setSaving] = useState(false)
  const [prefs, setPrefs] = useState<AppPreferences | null>(null)
  const [prefsError, setPrefsError] = useState<string | null>(null)
  const [prefsSaveError, setPrefsSaveError] = useState<string | null>(null)
  const [runner, setRunner] = useState<{ active: boolean } | null>(null)
  const [readerState, setReaderState] = useState<BackupReaderState | null>(null)
  const [connection, setConnection] = useState<TenantConnection | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [upgradeAttempted, setUpgradeAttempted] = useState(false)
  const showUpgradeNote = upgradeAttempted && community
  const updateDraft = (changes: Partial<ScheduleInput>) => {
    const next = { ...draft, ...changes }
    drafts.set(tenantId, next)
    setEdited(next)
    setUpgradeAttempted(false)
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

  const save = async () => {
    const keepSaved = current && (!enabled || (checked.schedule && displayed && sameRecurrence(checked.schedule, displayed)))
    const input = keepSaved ? { ...normalizeSchedule(current), enabled } : checked.schedule
    if (!input) {
      setAttempted(true)
      return
    }
    setAttempted(false)
    if (requiresScheduleUpgrade(plan, input) && !(current && sameRecurrence(current, input))) {
      setUpgradeAttempted(true)
      return
    }
    setSaving(true)
    try {
      await bridge.schedules.set(input)
      if (input.enabled) retireFirstBackupHero(tenantId)
      drafts.delete(tenantId)
      setEdited(undefined)
      toast(enabled ? "Schedule saved" : "Automatic backups paused", "success")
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
  const needsMethod = connectionNeedsMethod(connection) || Boolean(current?.pausedReason?.includes("Choose a sign-in method"))
  const sharedPause = waiting
    ? sharedSetup?.scheduleUsesValidatedStorage ? undefined : SHARED_ACCESS_PAUSE
    : ownedElsewhere ? OTHER_SCHEDULE_OWNER : current?.lastSkipped?.reason
  const schedulePaused = !!sharedPause
  const otherPaused = !azurePaused && Boolean(current?.enabled && current.pausedReason)
  const effective = useMemo(() => current?.enabled && !azurePaused && !otherPaused && !schedulePaused ? effectiveSchedule(current) : null, [current, azurePaused, otherPaused, schedulePaused])
  const fallbackWeekday = community && effective ? current?.fallbackWeekday : undefined
  const nextComputerRuns = useMemo(() => effective ? upcomingSlots(effective, new Date(), 3) : [], [effective])
  const preview = dirty && enabled && planKnown && !azureBlocked && !otherPaused && !schedulePaused && !needsMethod &&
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
      <TenantStorageSettings tenant={tenant} tenantName={tenantName} prefs={prefs} community={community} onStorageChange={onStorageChange} cloudOnly={!!cloud.config?.linked && !current?.enabled} />
      <BackupScopeSettings tenantId={tenantId} tenantName={tenantName} hasCloud={!!cloud.config} onSaved={() => setScopeVersion((version) => version + 1)} />
      <div className="space-y-4 rounded-3xl bg-white px-6 py-5 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="flex items-center gap-3">
          <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
            <CalendarClock className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-base font-medium text-gray-900">3 · Automatic backups</h2>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Where automatic backups run">
          <button
            type="button"
            role="radio"
            aria-checked={runnerKind === "computer"}
            onClick={() => setRunnerChoice("computer")}
            className={`flex items-start gap-3 rounded-3xl border-2 p-4 text-left ${runnerKind === "computer" ? "border-coral-500 bg-coral-500/10" : "border-gray-200 bg-white"}`}
          >
            <Monitor className="mt-0.5 h-5 w-5 flex-shrink-0" aria-hidden="true" />
            <span>
              <span className="block font-medium text-gray-900">On this computer</span>
              <span className="block text-xs text-gray-500">
                TenuVault runs the backup itself, in the window or the tray, signed in as you.
                {current?.enabled && !sharedPause ? ` ${describeSchedule(current)}.` : ""}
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
              <span className="flex items-center gap-2 font-medium text-gray-900">In Azure, no computer needed{plan !== null && !allows(plan, "azureStorage") && <PlanBadge feature="azureStorage" />}</span>
              <span className="block text-xs text-gray-500">
                A runbook in your own Azure Automation account, with a read-only managed identity.
                {cloud.config ? ` ${describeCloudSchedule(cloud.config)}.` : " Needs Pro or MSP and Azure storage."}
              </span>
            </span>
          </button>
        </div>

        {bothRunners && <NoticeCard tone="warning" summary="Both backup runners are on."
          details={`This computer (${describeSchedule(current!)}) and Azure${cloud.config ? ` (${describeCloudSchedule(cloud.config)})` : ""} make separate backups in the same storage. Pause either runner if you only need one.`} />}

        {runnerKind === "azure" ? (
          <CloudBackupSettings tenant={tenant} community={community} cloud={cloud} scopeVersion={scopeVersion} />
        ) : waiting ? <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
          {sharedSetup?.scheduleUsesValidatedStorage ? "Confirm Azure access before editing this schedule." : SHARED_ACCESS_PAUSE}
        </p> : (
        <>

        {sharedPause && <NoticeCard tone="warning" summary={sharedPause}
          details={sharedPause === OTHER_SCHEDULE_OWNER ? scheduleOwnerHelp(!!sharedSetup?.enabled) : undefined}
          action={<Link to={`/portal/settings?section=transfer&tenant=${tenantId}`} className={noticeActionClass}>Review shared settings</Link>} />}
        {fallbackWeekday !== undefined && current && <NoticeCard summary={`Runs weekly on ${WEEKDAYS[fallbackWeekday]} at ${current.time} on Community. Your saved schedule returns with Pro.`} />}
        {otherPaused && current?.pausedReason && (
          <NoticeCard
            tone="warning"
            summary={current.pausedReason}
            details="Your existing backups stay intact and readable. Scheduled backups will resume automatically once this is resolved."
            action={
              <Link to={settingsHref("signin", `sign-in-${tenantId.toLowerCase()}`)} className={noticeActionClass}>
                Choose a sign-in method
              </Link>
            }
          />
        )}
        {current?.enabled && community && tenant?.resources?.storageAccountName && !tenant.resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && (
          <NoticeCard summary="Paused: Azure storage needs Pro" action={<Button disabled={saving || !onStorageChange || !tenant?.credentials} onClick={async () => {
              if (!tenant?.credentials || !onStorageChange || !await confirm(LOCAL_SWITCH_CONFIRMATION)) return
              setSaving(true)
              try {
                onStorageChange(tenant, { kind: "local" })
                drafts.delete(tenantId)
                setEdited(undefined)
                reloadSchedules()
                toast("Weekly local backups enabled", "success")
              } catch (error) { toast(error instanceof Error ? error.message : String(error), "error") }
              finally { setSaving(false) }
            }}>Switch to weekly local backups</Button>} />
        )}
        {schedulesError && <NoticeCard tone="error" summary="Could not load the saved schedule."
          details={`${schedulesError} Saving is paused to protect the saved schedule.`}
          action={<Button variant="outline" size="sm" onClick={reloadSchedules}>Try again</Button>} />}

        <label className="flex items-center gap-3 text-sm text-gray-800">
          <input type="checkbox" className="h-4 w-4" checked={enabled} disabled={saving || (ownedElsewhere && !enabled)} onChange={event => updateDraft({ enabled: event.target.checked })} />
          Back up {tenantName} automatically
        </label>

        {enabled && <fieldset disabled={saving} className="min-w-0">
          <ScheduleFields id="schedule" draft={draft} onChange={updateDraft} community={community} allowBlackout attempted={attempted}
            planMessage={!planKnown ? license ? "Plan not verified" : "Checking plan" : undefined} />
        </fieldset>}

        <div className="space-y-2 border-t border-gray-100 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={!dirty || saving || (enabled && ownedElsewhere) || schedulesLoading || !!schedulesError || (enabled && !planKnown && !!checked.schedule && !isCommunitySchedule(checked.schedule))} onClick={() => void save()}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
            <ScheduleCaption text={caption ?? ""} />
            {attempted && enabled && checked.error && <p id="schedule-validation" role="alert" className="text-sm text-red-600">{checked.error}</p>}
          </div>
          {showUpgradeNote && <UpgradeNote feature="dailySchedule" tenantId={tenantId} />}
          {runs.length > 0 && <div className="rounded-2xl bg-gray-50 px-4 py-3 text-xs text-gray-700">
            <p className="font-medium text-gray-900">{dirty ? "Next runs (preview)" : "Next runs"}</p>
            <RunTimes runs={runs} timeZone={(preview ?? effective)?.timeZone} />
          </div>}
          {effective && runner && <p className="text-xs text-gray-500">{runner.active
            ? "Runs on this computer, also when TenuVault is closed."
            : "Runs while TenuVault is running. Manage background backups in Settings."}</p>}
        </div>

        {!showUpgradeNote && weeklyMessage && <p className="text-sm text-gray-500">{weeklyMessage}</p>}

        {license && !tenantPlan(license) && <NoticeCard summary="Automatic backups need an active license."
          action={<Link to="/license" className={noticeActionClass}>Open License</Link>} />}

        <div className="flex gap-3 rounded-3xl bg-gray-50 px-5 py-4 text-sm text-gray-700">
          <Info className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <p>
            {runner?.active
              ? "On this computer, missed backups run at the next background check after the computer wakes or you sign in."
              : "On this computer, missed backups run when TenuVault is running again, in the window or the tray."}{" "}
            Schedules use the time zone selected above, or this computer’s time zone by default.
          </p>
        </div>
        <div className="space-y-2 border-t border-gray-100 pt-5 text-sm text-gray-700">
          <h3 className="font-medium text-gray-900">Sign-in at night</h3>
          <p>
            {scheduledIdentity(readerState?.reader ?? null) === "reader"
              ? "Scheduled backups on this computer use the read-only Backup Reader for the services it can read, so Conditional Access sign-in frequency cannot stop them. Manual backups, restores and every change still use your own sign-in."
              : "Scheduled backups on this computer run as you. When a Conditional Access sign-in frequency policy ends your session at night, they stop until you sign in again. The optional Backup Reader (Pro and MSP) reads Intune for scheduled backups only, with its own read-only app registration and a certificate on this computer."}{" "}
            <Link to={settingsHref("background")} className="font-medium underline">Backup Reader settings</Link>
          </p>
        </div>
        <div className="space-y-2 border-t border-gray-100 pt-5 text-sm text-gray-700">
          <h3 className="font-medium text-gray-900">Background backups</h3>
          <Link to={settingsHref("background")} className="font-medium underline">Settings &gt; Background backups</Link>
          {prefs && <>
            <p className="text-xs text-gray-500">Saved automatically for all tenants.</p>
            <label className="flex items-center gap-3">
              <input type="checkbox" className="h-4 w-4" checked={prefs.startAtLogin} onChange={(e) => void setPreference({ startAtLogin: e.target.checked })} />
              Start TenuVault in the tray when I sign in to this computer
            </label>
            <label className="flex items-center gap-3">
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={prefs.keepRunningInTray}
                onChange={(e) => void setPreference({ keepRunningInTray: e.target.checked })}
              />
              Keep running in the tray when I close the window
            </label>
            {prefsSaveError && <p role="alert" className="text-xs text-red-600">Could not save the background backup setting: {prefsSaveError}</p>}
          </>}
          {prefsError && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="text-xs text-red-600">Could not load the background backup settings: {prefsError}</p>
              <Button variant="outline" size="sm" onClick={loadPrefs}>Try again</Button>
            </div>
          )}
        </div>
        </>
        )}
      </div>
      </div>

      <div className="space-y-5 self-start rounded-3xl bg-white p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <h3 className="text-xl font-medium tracking-tight text-gray-900">Status</h3>
        <dl className="space-y-4 text-sm">
          <div>
            <dt className="text-xs text-gray-500">Scheduled backups run as</dt>
            <dd className="mt-0.5 text-base text-gray-900">
              {needsMethod ? (
                <Link to={settingsHref("signin", `sign-in-${tenantId.toLowerCase()}`)} className="underline decoration-gray-400 underline-offset-4 hover:text-gray-700">
                  Choose a sign-in method
                </Link>
              ) : scheduledIdentity(readerState?.reader ?? null) === "reader" ? (
                <>
                  Backup Reader (read-only)
                  <span className="block text-xs text-gray-500">
                    {readerState?.reader?.lastRun
                      ? `Last run with the reader: ${readerState.reader.lastRun.status.toLowerCase()}, ${formatWhen(readerState.reader.lastRun.at)}.`
                      : `Certificate valid until ${formatWhen(readerState?.reader?.notAfter)}.`}{" "}
                    <Link to={settingsHref("background")} className="font-medium underline">Backup Reader settings</Link>
                  </span>
                </>
              ) : scheduledIdentity(readerState?.reader ?? null) === "expired" ? (
                <>
                  You (your sign-in)
                  <span className="block text-xs text-gray-500">
                    The Backup Reader certificate expired. <Link to={settingsHref("background")} className="font-medium underline">Renew it in Settings</Link>
                  </span>
                </>
              ) : scheduledIdentity(readerState?.reader ?? null) === "waiting" ? (
                <>
                  You (your sign-in)
                  <span className="block text-xs text-gray-500">
                    Backup Reader setup is waiting. <Link to={settingsHref("background")} className="font-medium underline">Finish it in Settings</Link>
                  </span>
                </>
              ) : (
                <>
                  You (your sign-in)
                  {readerState?.available && (
                    <span className="block text-xs text-gray-500">
                      If sign-in frequency ends your session at night, the <Link to={settingsHref("background")} className="font-medium underline">Backup Reader</Link> keeps these backups running.
                    </span>
                  )}
                </>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">Next backup</dt>
            <dd className="mt-0.5 text-base text-gray-900">{azurePaused ? "Paused: Azure storage needs Pro" : current?.pausedReason ?? sharedPause ?? formatWhen(current?.nextRunAt, effective?.timeZone)}</dd>
          </div>
          {current?.lastSkipped && <div>
            <dt className="text-xs text-gray-500">Last skipped backup</dt>
            <dd className="mt-0.5 text-base text-gray-900">{formatWhen(current.lastSkipped.slot)}</dd>
          </div>}
          {runnerKind === "computer" && nextComputerRuns.length > 0 && <div>
            <dt className="text-xs text-gray-500">Upcoming backups on this computer</dt>
            <dd><RunTimes runs={nextComputerRuns} timeZone={effective?.timeZone} /></dd>
          </div>}
          <div>
            <dt className="text-xs text-gray-500">{current?.lastStatus === "Cancelled" ? "Last automatic backup cancelled" : current?.lastStatus === "Failed" ? "Last automatic backup attempt failed" : "Last automatic backup"}</dt>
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
                    {current.lastMessage && <span className="block text-xs text-gray-500">{current.lastMessage}</span>}
                  </span>
                </>
              ) : (
                "None yet"
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">Backups are stored</dt>
            <dd className="mt-0.5 text-base text-gray-900">{storageLabel(tenant?.resources?.storageAccountName)}</dd>
          </div>
          {cloud.config && (
            <div>
              <dt className="text-xs text-gray-500">Cloud backups (Azure)</dt>
              <dd className="mt-0.5 text-base text-gray-900">
                {describeCloudSchedule(cloud.config)}
                <span className="block text-xs text-gray-500">
                  {tenant?.resources?.storageAccountName && cloud.config.storageAccount &&
                  tenant.resources.storageAccountName.toLowerCase() !== cloud.config.storageAccount.toLowerCase()
                    ? `Writes to ${cloud.config.storageAccount}, not this tenant's current storage. Run cloud setup again for the new account.`
                    : cloud.statusError
                      ? "Last run could not be read from storage"
                      : cloud.status
                        ? `Last run ${formatWhen(cloud.status.lastRunAt)}: ${cloud.status.lastMessage}`
                        : "No cloud run reported yet"}
                </span>
              </dd>
            </div>
          )}
          {prefs && (
            <div>
              <dt className="text-xs text-gray-500">Kept for</dt>
              <dd className="mt-0.5 text-base text-gray-900">
                {community
                  ? `${prefs.retentionDays === 0 ? COMMUNITY_RETENTION_DAYS : Math.min(prefs.retentionDays, COMMUNITY_RETENTION_DAYS)} days (Community)`
                  : prefs.retentionDays === 0 ? "Forever" : `${prefs.retentionDays} days (change in Settings)`}
              </dd>
            </div>
          )}
          {refusalsError && <p role="alert" className="text-xs text-red-600">Could not load the refused backups: {refusalsError}</p>}
          {refusals.length > 0 && (
            <div>
              <dt className="text-xs text-gray-500">Backups that did not run</dt>
              <dd>
                <ul className="mt-1 space-y-2">
                  {refusals.slice(0, REFUSALS_SHOWN).map((refusal) => (
                    <li key={`${refusal.at}-${refusal.trigger}`} className="flex items-start gap-2 text-gray-900">
                      <ShieldAlert className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600" />
                      <span>
                        {formatWhen(refusal.slot ?? refusal.at)}, {refusal.trigger === "tray" ? "from the tray" : "scheduled"}
                        <span className="block text-xs text-gray-500">{refusal.reason}</span>
                      </span>
                    </li>
                  ))}
                </ul>
                {refusals.length > REFUSALS_SHOWN && (
                  <p className="mt-1 text-xs text-gray-500">and {refusals.length - REFUSALS_SHOWN} earlier</p>
                )}
              </dd>
            </div>
          )}
        </dl>
      </div>
    </div>
  )
}

/** What the tenant backs up automatically, and the starting point of manual backups. */
function BackupScopeSettings({ tenantId, tenantName, hasCloud, onSaved }: BackupSchedulePanelProps & { hasCloud?: boolean; onSaved?: () => void }) {
  const [saved, setSaved] = useState<BackupScope | null>(null)
  const [isSaved, setIsSaved] = useState(false)
  const [selection, setSelection] = useState<ServiceSelection>(DEFAULT_SELECTION)
  const [scope, setScope] = useState<BackupScope | null>(null)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editingScope, setEditingScope] = useState(false)

  const load = () => {
    setLoadError(null)
    bridge.backups.scope(tenantId).then((setting) => {
      setSelection(setting.selection ?? DEFAULT_SELECTION)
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
        <h2 className="text-base font-medium text-gray-900">2 · What to back up</h2>
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-red-600">Could not load what {tenantName} backs up: {loadError}</p>
          <Button variant="outline" size="sm" onClick={load}>Try again</Button>
        </div>
      </div>
    )
  }
  const dirty = normalizeScope(scope).excluded.join() !== normalizeScope(saved).excluded.join()
  const empty = includedTypes(scope, selection).length === 0

  const save = async () => {
    setSaving(true)
    try {
      const setting = await bridge.backups.setScope(tenantId, scope)
      setSaved(setting.scope)
      setScope(setting.scope)
      setIsSaved(true)
      setEditingScope(false)
      onSaved?.()
      toast(
        hasCloud
          ? `${tenantName} now backs up on this computer: ${describeScope(setting.scope).toLowerCase()}. Cloud backups keep the scope from their Azure setup. Run cloud setup again to change theirs.`
          : `${tenantName} now backs up: ${describeScope(setting.scope).toLowerCase()}.`,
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
          <h2 className="text-base font-medium text-gray-900">2 · What to back up</h2>
          <p className="truncate text-sm text-gray-500">
            {describeScope(saved)}{isSaved ? "" : " (default)"}, used by backups on this computer and "Back up all tenants now"
          </p>
        </div>
        {!editingScope && (
          <Button variant="outline" size="sm" onClick={() => setEditingScope(true)}>Edit</Button>
        )}
      </div>
      {editingScope && (
        <div className="mt-4 space-y-4 border-t border-gray-100 pt-4">
          <p className="text-sm text-gray-500">
            Used by backups on this computer and "Back up all tenants now", preselected when you run a backup by hand, and
            copied into cloud setup. Existing cloud backups keep the scope from their Azure setup: run cloud setup again after changing this.
          </p>
          <BackupScopePicker selection={selection} value={scope} onChange={setScope} disabled={saving} />
          <div className="flex items-center gap-3">
            <Button disabled={!dirty || empty || saving} onClick={() => void save()}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => { setScope(saved); setEditingScope(false) }}>Done</Button>
            {empty && <span className="text-sm text-red-600">Choose at least one type.</span>}
          </div>
        </div>
      )}
    </div>
  )
}

/** The tenant's storage choice, edited here and in Settings through the same chooser. */
function TenantStorageSettings({ tenant, tenantName, prefs, community, onStorageChange, cloudOnly }: { tenant: Tenant | null; tenantName: string; prefs: AppPreferences | null; community: boolean; onStorageChange?: (tenant: Tenant, choice: StorageChoice) => void; cloudOnly?: boolean }) {
  const waiting = waitingForSharedAccess(useHostedSetup(tenant?.credentials?.tenantId))
  const { confirm, confirmDialog } = useConfirm()
  const [editing, setEditing] = useState(false)
  const [choice, setChoice] = useState<StorageChoice | null>(null)
  const [draft, setDraft] = useState<StorageChooserDraft | null>(null)
  const [settings, setSettings] = useState<BackupSettings | null>(null)
  const [exporting, setExporting] = useState(false)
  const saveRecoveryKey = async () => {
    setExporting(true)
    try {
      const result = await bridge.backups.exportRecoveryKey()
      if (result.saved) {
        setSettings(await bridge.backups.settings())
        toast("Recovery key saved. Move it to a safe place.", "success")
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
    if (choice.kind === "local" && !local && !await confirm(LOCAL_SWITCH_CONFIRMATION)) return
    onStorageChange(tenant, choice)
    toast(`Backups for ${tenantName} now go to ${choice.kind === "local" ? "this device" : choice.storageAccountName}.`, "success")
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
            1 · Backup storage
            <span className="flex items-center gap-1.5 text-sm font-normal text-gray-700">
              {local ? <HardDrive className="h-4 w-4 flex-shrink-0" aria-hidden="true" /> : <Cloud className="h-4 w-4 flex-shrink-0" aria-hidden="true" />}
              {storageLabel(account || undefined)}
            </span>
          </h2>
          <p className="text-xs break-words text-gray-500">
            {local
              ? `Backups for ${tenantName} go to ${settings?.localFolder ?? "the backup folder on this device"}${settings?.recoveryExported ? `, recovery key ${settings.keyFingerprint} saved` : ""}.`
              : `Backups for ${tenantName} go to container intune-backups${tenant?.resources?.resourceGroupName ? `, ${tenant.resources.resourceGroupName}` : ""}.`}
            {prefs ? ` Kept for ${community ? `${prefs.retentionDays === 0 ? COMMUNITY_RETENTION_DAYS : Math.min(prefs.retentionDays, COMMUNITY_RETENTION_DAYS)} days (Community)` : prefs.retentionDays === 0 ? "forever" : `${prefs.retentionDays} days`}${cloudOnly && !local ? ", applied on the next desktop backup with an admin's sign-in (the cloud runbook cannot delete, so cloud backups stay longer until then)" : ""}.` : ""}
            {" "}Backups never go to a TenuVault server.
          </p>
        </div>
        <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2">
          {!waiting && local && tenant && savedAzureStorage(tenant) && <Button variant="outline" size="sm" disabled={!onStorageChange} onClick={() => onStorageChange?.(tenant, savedAzureStorage(tenant)!)}>Switch back to saved Azure storage</Button>}
          <Button variant="outline" size="sm" disabled={!tenant?.credentials || !onStorageChange} onClick={() => { setChoice(null); setEditing(true) }}>
            Change storage
          </Button>
          <Link to={settingsHref("storage")} className="inline-flex items-center rounded-full px-2 py-1.5 text-xs font-medium underline">
            Folder and recovery key
          </Link>
        </div>
      </div>
      {local && settings && !settings.recoveryExported && <NoticeCard className="mt-3" tone="warning"
        summary={`Recovery key ${settings.keyFingerprint} has not been saved yet.`}
        action={<Button variant="outline" size="sm" disabled={exporting} onClick={() => void saveRecoveryKey()}>Save recovery key</Button>} />}
      {community && local && <div className="mt-3"><UpgradeNote feature="azureStorage" /></div>}

      <Dialog open={editing} onOpenChange={(open) => { if (!open) { setDraft(null); setEditing(false) } }}>
        <DialogContent className="sm:max-w-[620px]">
          <DialogHeader>
            <DialogTitle>Backup storage for {tenantName}</DialogTitle>
            <DialogDescription>
              New backups go to the location you choose. Existing backups stay where they are and are only listed
              while that location is selected.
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
            <Button variant="outline" onClick={() => { setDraft(null); setEditing(false) }}>Cancel</Button>
            <Button disabled={!choice} onClick={save}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
