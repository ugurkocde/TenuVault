import { UiText, uiKnown, uiLocale, useUiText, uiEnglish } from "@desktop/lib/i18n"
import { SharedSetupNotice, useHostedSetup, waitingForSharedAccess } from "./SharedSetupNotice"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { useEffect, useMemo, useState } from "react"
import { AlertCircle, CalendarClock, Check, CheckCircle2, Cloud, Copy, ExternalLink, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "~/components/ui/button"
import type { Tenant } from "~/contexts/TenantContext"
import setupScript from "../../../resources/New-TenuVaultCloudBackup.ps1?raw"
import runbookScript from "../../../resources/runbooks/Invoke-TenuVaultBackup.ps1?raw"
import {
  CLOUD_BACKUP_GUIDE_URL,
  PLAIN_CLOUD_RUNBOOK,
  cloudRunbookNeedsUpgrade,
  cloudSchedulePortalUrl,
  cloudSetupCommand,
  deployToAzureUrl,
  nextRunsInZone,
  parseCloudSetup,
} from "../../shared/cloud-backup"
import { LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { scheduleDraft, validateScheduleDraft } from "../lib/schedule-draft"
import { ScheduleFields } from "./ScheduleFields"
import { normalizeScope, presetOf } from "../../shared/intune/scope"
import type { Plan } from "../../shared/plans"
import { bridge } from "../lib/bridge"
import type { CloudBackupState } from "../lib/cloud-backup"
import { describeCloudSchedule, describeRecurrence, formatWhen, weekdayName } from "../lib/schedules"
import { scriptWithHeader, setupScriptWithHeader } from "../lib/script-header"
import { toast } from "../lib/toast"
import { UpgradeNote } from "./UpgradeNote"

/** One month with the days a backup runs marked, starting with the month of the next run. */
function RunsCalendar({ runs, timeZone, hourly }: { runs: Date[]; timeZone: string; hourly: boolean }) {
  const ui = useUiText()
  const zonedDay = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
  const dayKey = (date: Date) => zonedDay.format(date)
  const first = new Date(dayKey(runs[0] ?? new Date()) + "T00:00:00Z")
  const year = first.getUTCFullYear()
  const month = first.getUTCMonth()
  const start = new Date(Date.UTC(year, month, 1))
  const cells: Array<Date | null> = [
    ...Array.from({ length: start.getUTCDay() }, () => null),
    ...Array.from({ length: new Date(Date.UTC(year, month + 1, 0)).getUTCDate() }, (_, i) => new Date(Date.UTC(year, month, i + 1))),
  ]
  const runDays = new Set(runs.map(dayKey))
  const today = dayKey(new Date())
  return (
    <div className="rounded-2xl border border-gray-100 p-4">
      <p className="text-sm font-medium text-gray-900">
        {start.toLocaleDateString(uiLocale(), { month: "long", year: "numeric", timeZone: "UTC" })}
      </p>
      <div className="mt-3 grid grid-cols-7 gap-1 text-center text-xs">
        {[0, 1, 2, 3, 4, 5, 6].map((day) => (
          <span key={day} className="py-1 text-gray-400">{weekdayName(day, "short").slice(0, 2)}</span>
        ))}
        {cells.map((date, index) =>
          date ? (
            <span
              key={index}
              className={[
                "flex aspect-square items-center justify-center rounded-full",
                (hourly ? date >= first : runDays.has(date.toISOString().slice(0, 10))) ? "bg-coral-500 font-medium text-white" : "text-gray-600",
                date.toISOString().slice(0, 10) === today ? "ring-2 ring-gray-300 ring-inset" : "",
              ].join(" ")}
            >
              {date.getUTCDate()}
            </span>
          ) : (
            <span key={index} />
          ),
        )}
      </div>
      <ul className="mt-3 space-y-1 text-xs text-gray-500">
        {runs.slice(0, 3).map((run) => (
          <li key={run.toISOString()}>
            {ui("settings.nextWhen", { when: formatWhen(run.toISOString(), timeZone, false) })}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * The Azure half of "Where backups run": setup hand-off (Deploy to Azure, setup script, paste
 * the printed result back), then the recorded schedule, its next runs and the runbook's last
 * reported result. The app itself never creates or edits the Azure resources.
 */
export function CloudBackupSettings({ tenant, plan, auditLog, cloud, scopeVersion = 0 }: { tenant: Tenant | null | undefined; plan: Plan | null; auditLog?: false; cloud: CloudBackupState; scopeVersion?: number }) {
  const ui = useUiText()
  const tenantId = tenant?.credentials?.tenantId ?? ""
  const sharedSetup = useHostedSetup(tenantId)
  const tenantName = tenant?.name ?? ui("common.thisTenant")
  const storageAccount = tenant?.resources?.storageAccountName ?? ""
  const community = plan === "community"
  const localStorage = !storageAccount || storageAccount.startsWith(LOCAL_STORAGE_PREFIX)
  const [pasted, setPasted] = useState("")
  const [pasteError, setPasteError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [replacing, setReplacing] = useState(false)
  const [draft, setDraft] = useState(() => scheduleDraft(tenantId, "daily"))
  const [setupMethod, setSetupMethod] = useState<"template" | "script">("template")
  const usingTemplate = setupMethod === "template"
  const [excluded, setExcluded] = useState<string[]>(["Apps"])
  // "keep" puts no change report parameter on the command, so a rerun keeps the earlier choice.
  const [changeReport, setChangeReport] = useState<"keep" | "off" | "names" | "full">("keep")
  const [withoutActors, setWithoutActors] = useState(false)
  const computerZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const timeZone = draft.timeZone ?? computerZone
  const visibleDraft = useMemo(() => ({ ...draft, tenantId, times: usingTemplate ? undefined : draft.times }), [draft, tenantId, usingTemplate])
  const checked = useMemo(() => validateScheduleDraft(visibleDraft), [visibleDraft])

  useEffect(() => {
    if (!tenantId) return
    void bridge.backups.scope(tenantId).then((setting) => setExcluded(normalizeScope(setting.scope).excluded)).catch(() => undefined)
  }, [tenantId, scopeVersion])

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(key)
      setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000)
    } catch (error) {
      toast(ui("common.copyingFailedError", { error: uiKnown(error instanceof Error ? error.message : String(error)) }), "error")
    }
  }
  const copyButton = (key: string, label: string, text: string) => (
    <Button variant="outline" size="sm" onClick={() => void copy(key, text)}>
      {copied === key ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
      {copied === key ? ui("common.copied") : label}
    </Button>
  )

  const preset = presetOf({ excluded })
  const command = useMemo(() => {
    if (localStorage || !checked.schedule) return null
    const base = cloudSetupCommand({
      ...checked.schedule,
      storageAccount,
      timeZone,
      scope: preset === "everything" ? "everything" : "policies",
      plan,
      auditLog,
      changeReport: changeReport === "keep" ? undefined : changeReport,
      withoutActors,
      tenantName: tenant?.name,
      resourceGroup: tenant?.resources?.resourceGroupName || undefined,
      location: tenant?.resources?.resourceGroupLocation || undefined,
      subscriptionId: tenant?.resources?.subscriptionId || undefined,
    })
    return preset === "custom" ? `${base} -ExcludedFolders "${excluded.join(",")}"` : base
  }, [localStorage, checked.schedule, storageAccount, timeZone, preset, excluded, plan, auditLog, changeReport, withoutActors, tenant])

  const applyPaste = async () => {
    const config = parseCloudSetup(pasted)
    if (!config) {
      setPasteError(ui("settings.thatDoesNotLookLike"))
      return
    }
    if (config.tenantId !== tenantId.toLowerCase()) {
      setPasteError(ui("common.thatSetupIsForAnother", { tenantId: config.tenantId, tenantName }))
      return
    }
    setPasteError(null)
    try {
      await cloud.save(config)
    } catch (error) {
      setPasteError(ui("settings.theSetupCouldNotBe", { error: uiKnown(error instanceof Error ? error.message : String(error)) }))
      return
    }
    setReplacing(false)
    setPasted("")
    toast(config.linked ? ui("settings.cloudBackupsRecordedForThis") : ui("settings.cloudSetupRecordedItsSchedule"), "success")
  }

  const forget = async () => {
    try {
      await cloud.clear()
    } catch (error) {
      toast(ui("settings.theCloudSetupCouldNot", { error: uiKnown(error instanceof Error ? error.message : String(error)) }), "error")
    }
  }

  const config = cloud.config
  const secondaryAccount = config?.secondaryStorageAccount
  const secondaryContainer = config?.secondaryContainer
  const lastCopy = cloud.statusError ? "unavailable" : cloud.secondaryCopy
  const secondaryCopy = lastCopy === "unavailable" ? lastCopy
    : lastCopy?.storageAccount === secondaryAccount && lastCopy?.container === secondaryContainer ? lastCopy?.result : undefined
  const viewingSecondary = storageAccount === secondaryAccount && secondaryContainer === "intune-backups"
  const runs = useMemo(
    () => (config?.linked && config.time ? nextRunsInZone(config, config.timeZone || computerZone, new Date(), 31 * 4) : []),
    [config, computerZone],
  )
  const previewRuns = useMemo(() => checked.schedule ? nextRunsInZone(checked.schedule, timeZone, new Date(), 31 * 4) : [], [checked.schedule, timeZone])
  const storageMoved = Boolean(storageAccount && config?.storageAccount && storageAccount.toLowerCase() !== config.storageAccount.toLowerCase())
  const oldRunbook = cloud.status && cloudRunbookNeedsUpgrade(cloud.status.runbookVersion)
  const audit = cloud.status
  const auditEventCount = (audit?.auditPending ?? 0) + (audit?.auditOlderPending ?? 0)
  const auditNeedsReview = audit && (!audit.auditCapability || audit.auditStatusUnavailable || auditEventCount > 0 || audit.auditScanIncomplete || audit.auditOlderUnchecked || audit.auditReceiptFailed)
  const select = "h-10 rounded-full border border-gray-300 bg-white px-4 text-sm"

  if (waitingForSharedAccess(sharedSetup)) return <SharedSetupNotice state={sharedSetup} tenantId={tenantId} />
  if (tenantId && bridge.hostedSettings && !sharedSetup?.alternate && (!sharedSetup || sharedSetup.phase === "syncing")) {
    return <p role="status" aria-live="polite" className="text-sm text-muted-foreground">{ui("common.checkingForASharedBackup")}</p>
  }
  return (
    <div className="space-y-5">
      <SharedSetupNotice state={sharedSetup} tenantId={tenantId} />
      <NoticeCard summary={ui("settings.runScheduledBackupsForTenant", { tenantName })}
        details={ui("settings.theRunbookRunsInYour")} />

      {community && <UpgradeNote feature="azureStorage" />}
      {!community && localStorage && <NoticeCard summary={ui("settings.theAzureRunnerNeedsAzure")}
        details={ui("settings.chooseAnAzureStorageAccount")} />}

      {config && !replacing ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <div className="space-y-4 text-sm text-gray-700">
            <dl className="space-y-3">
              <div>
                <dt className="text-xs text-gray-500">{ui("settings.runsInAzure")}</dt>
                <dd className="mt-0.5 text-base text-gray-900">{describeCloudSchedule(config)}</dd>
                <dd className="text-xs text-gray-500">
                  {ui("settings.automationAccountAutomationAccountResource", { automationAccount: config.automationAccount, resourceGroup: config.resourceGroup, scheduleName: config.scheduleName, storageAccount: config.storageAccount })}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-gray-500">{ui("settings.lastCloudBackup")}</dt>
                <dd className="mt-0.5 flex items-start gap-2 text-base text-gray-900">
                  {cloud.statusError ? (
                    <NoticeCard summary={ui("settings.theLastCloudRunCould")} tone="error" details={uiKnown(cloud.statusError)} />
                  ) : cloud.status ? (
                    <>
                      {cloud.status.lastStatus === "Success"
                        ? <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-green-600" aria-hidden="true" />
                        : <AlertCircle className={`mt-0.5 h-4 w-4 flex-shrink-0 ${cloud.status.lastStatus === "Failed" ? "text-red-600" : "text-amber-600"}`} aria-hidden="true" />}
                      <span>
                        {formatWhen(cloud.status.lastRunAt)}
                        <span className="block text-xs text-gray-500">
                          {ui("settings.lastMessageRunbookRunbookVersion", { lastMessage: uiKnown(cloud.status.lastMessage), runbookVersion: cloud.status.runbookVersion })}
                        </span>
                      </span>
                    </>
                  ) : (
                    ui("settings.noneReportedYet")
                  )}
                </dd>
              </div>
              {!community && secondaryAccount && secondaryContainer && (
                <div>
                  <dt className="text-xs text-gray-500">{ui("settings.secondaryCopy")}</dt>
                  <dd className="mt-0.5 break-words text-base text-gray-900">{secondaryAccount} / {secondaryContainer}</dd>
                  <dd className={`text-xs ${secondaryCopy === "Failed" ? "text-amber-800" : "text-gray-500"}`}>
                    {secondaryCopy === "Verified" ? ui("settings.lastCopyVerified")
                      : secondaryCopy === "Failed" ? ui("settings.lastCopyCouldNotBeVerified")
                        : secondaryCopy === "Skipped" ? ui("settings.copySkippedPrimaryIncomplete")
                          : secondaryCopy === "unavailable" ? ui("settings.lastCopyResultNotRead")
                            : ui("settings.noCopyResultForThisTarget")}
                  </dd>
                </div>
              )}
            </dl>
            {(storageMoved || oldRunbook || !config.linked) && <NoticeCard
              tone={storageMoved || oldRunbook ? "warning" : "neutral"}
              summary={viewingSecondary ? ui("settings.showingTheSecondaryAccount", { storageAccount: config.storageAccount }) : storageMoved ? ui("settings.theAzureRunnerWritesTo")
                : oldRunbook ? ui("settings.updateTheAzureBackupRunbook") : ui("settings.theAzureRunnersManagedIdentity")}
              action={<button type="button" className={noticeActionClass} onClick={() => void bridge.app.openExternal(CLOUD_BACKUP_GUIDE_URL)}>{ui("settings.openCloudBackupGuide")}</button>}
              details={<>
                {storageMoved && !viewingSecondary && <p>{ui("settings.theRunnerWritesToStorage", { storageAccount: config.storageAccount, tenantStorageAccount: storageAccount })}</p>}
                {oldRunbook && audit && (cloudRunbookNeedsUpgrade(audit.runbookVersion, PLAIN_CLOUD_RUNBOOK)
                  ? <p>{ui("settings.theRunnerUsesRunbookRunbook", { runbookVersion: audit.runbookVersion })}</p>
                  : <p>{ui("settings.theRunnerUsesRunbookRunbookVersion", { runbookVersion: audit.runbookVersion })}</p>)}
                {!config.linked && <p>{ui("settings.aGlobalAdministratorMustAssign")}</p>}
              </>} />}
            {auditNeedsReview && <NoticeCard
              tone={audit.auditReceiptFailed ? "error" : auditEventCount > 0 ? "warning" : "neutral"}
              summary={audit.auditReceiptFailed ? ui("settings.theLastAzureBackupAudit")
                : auditEventCount > 0 ? ui("settings.atLeastCountAzureAudit", { count: auditEventCount }) : ui("settings.azureAuditRecordingNeedsReview")}
              details={<>
                {!audit.auditCapability && <p>{ui("settings.runCloudSetupAgainTo")}</p>}
                {(audit.auditStatusUnavailable || audit.auditReceiptFailed) && <p>{ui("settings.checkTheAutomationJobOutput")}</p>}
                {!!audit.auditPending && <p>{ui("settings.atLeastCountCloudAudit", { count: audit.auditPending })}</p>}
                {audit.auditScanIncomplete && <p>{ui("settings.theLatestCloudRunChecked")}</p>}
                {!!audit.auditOlderPending && <p>{ui("settings.countOlderAuditReceiptsNeed", { count: audit.auditOlderPending })}</p>}
                {audit.auditOlderUnchecked && <p>{ui("settings.runReplayolderauditToCheckOlder")}</p>}
              </>} />}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void bridge.app.openExternal(cloudSchedulePortalUrl(config))}>
                <ExternalLink className="mr-2 h-4 w-4" /> {ui("settings.openScheduleInAzure")}
              </Button>
              <Button variant="outline" size="sm" onClick={cloud.refresh}>
                <RefreshCw className="mr-2 h-4 w-4" /> {ui("settings.refreshStatus")}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setReplacing(true)}>{ui("settings.updateFromSetupOutput")}</Button>
              <Button variant="ghost" size="sm" onClick={() => void forget()}>
                <Trash2 className="mr-2 h-4 w-4" /> {ui("settings.forgetOnThisComputer")}
              </Button>
            </div>
            <p className="text-xs text-gray-500">
              {ui("settings.changingTheTimeScopeOr")}
            </p>
          </div>
          {runs.length > 0 ? <RunsCalendar runs={runs} timeZone={config.timeZone || computerZone} hourly={config.frequency === "interval"} /> : (
            <p className="self-start rounded-2xl border border-gray-100 p-4 text-sm text-gray-500">
              {config.time ? ui("settings.noUpcomingRunsToShow2") : ui("settings.noUpcomingRunsToShow")}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          <ol className="list-decimal space-y-3 pl-5 text-sm text-gray-700">
            <li>
              {preset === "custom"
                ? ui("settings.pickWhenCloudBackupsRunWhatThey", { count: excluded.length })
                : preset === "everything"
                  ? ui("settings.pickWhenCloudBackupsRunWhat")
                  : ui("settings.pickWhenCloudBackupsRun")}
              <div className="mt-3 space-y-3">
                <label className="block space-y-1.5">
                  <span className="block font-medium text-gray-900">{ui("settings.setupMethod")}</span>
                  <select id="cloud-setup-method" className={select} value={setupMethod} onChange={event => setSetupMethod(event.target.value === "script" ? "script" : "template")}>
                    <option value="template">{ui("common.deployToAzure")}</option>
                    <option value="script">{ui("settings.powershellSetupScript")}</option>
                  </select>
                </label>
                <ScheduleFields id="cloud" draft={visibleDraft} maxTimes={usingTemplate ? 1 : 4} onChange={changes => setDraft(previous => {
                  const next = { ...previous, ...changes }
                  if (usingTemplate && previous.times && changes.time !== undefined) next.times = [changes.time, ...previous.times.slice(1)]
                  return next
                })} />
                {checked.error && tenantId && <p role="alert" className="text-sm text-red-600">{uiKnown(checked.error)}</p>}
                {checked.schedule && <p className="text-sm text-gray-500">{describeRecurrence({ ...checked.schedule, timeZone })}</p>}
                <div className="space-y-1.5">
                  <label htmlFor="cloud-change-report" className="block text-sm font-medium text-gray-900">{ui("settings.changeReportByEmail")}</label>
                  <select id="cloud-change-report" className={select} value={changeReport} onChange={(e) => setChangeReport(e.target.value as "keep" | "off" | "names" | "full")}>
                    <option value="keep">{ui("settings.keepTheCurrentChoiceOff")}</option>
                    <option value="off">{ui("common.off")}</option>
                    <option value="names">{ui("settings.whichSettingsChanged")}</option>
                    <option value="full">{ui("settings.withSettingValues")}</option>
                  </select>
                </div>
              </div>
              {(changeReport === "names" || changeReport === "full") && (
                <>
                  <label className="mt-3 flex items-center gap-2 text-sm text-gray-900">
                    <input type="checkbox" className="h-4 w-4" checked={withoutActors} onChange={(e) => setWithoutActors(e.target.checked)} />
                    {ui("settings.leaveOutWhoMadeEach")}
                  </label>
                  <p className="mt-2 max-w-2xl text-xs text-gray-500">
                    {withoutActors
                      ? ui("settings.afterEveryCompleteCloudBackup")
                      : ui("settings.afterEveryCompleteCloudBackupWhat")}
                  </p>
                </>
              )}
              {previewRuns.length > 0 && <div className="mt-4 max-w-sm"><RunsCalendar runs={previewRuns} timeZone={timeZone} hourly={draft.frequency === "interval"} /></div>}
            </li>
            <li>
              {usingTemplate
                ? ui("settings.enterTheScheduleChoicesAbove")
                : localStorage ? ui("settings.chooseAzureBackupStorageTo") : ui("settings.runTheSetupCommandAlongside")}
              <div className="mt-3 flex flex-wrap gap-2">
                {usingTemplate ? (
                  <Button size="sm" disabled={community || localStorage || !checked.schedule} onClick={() => void bridge.app.openExternal(deployToAzureUrl())}>
                    <Cloud className="mr-2 h-4 w-4" /> {ui("common.deployToAzure")}
                  </Button>
                ) : <>
                  {command && copyButton("command", ui("common.copySetupCommand"), command)}
                  {copyButton("setup", ui("common.copySetupScript"), setupScriptWithHeader([ui("common.scriptSaveNextToRunbooks", { script: "New-TenuVaultCloudBackup.ps1", runbook: "Invoke-TenuVaultBackup.ps1" }), ui("common.scriptGuide", { url: CLOUD_BACKUP_GUIDE_URL })], setupScript))}
                  {copyButton("runbook", ui("common.copyRunbook"), scriptWithHeader([uiEnglish("common.scriptSaveRunbook", { runbook: "runbooks/Invoke-TenuVaultBackup.ps1", script: "New-TenuVaultCloudBackup.ps1" })], runbookScript))}
                </>}
                <Button variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(CLOUD_BACKUP_GUIDE_URL)}>
                  <ExternalLink className="mr-2 h-4 w-4" /> {ui("common.setupGuide")}
                </Button>
              </div>
              {!usingTemplate && command && <code className="mt-3 block break-all rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{command}</code>}
              {!usingTemplate && command && <p className="mt-2 text-xs text-gray-500">
                <UiText id="settings.addAlertemailYouContosoCom" components={{ span: <span className="font-mono" />, span1: <span className="font-mono" /> }} />
              </p>}
            </li>
            <li>
              <UiText id="settings.pasteTheBlockTheSetup" components={{ span: <span className="font-mono" /> }} />
              <textarea
                className="mt-3 w-full rounded-2xl border border-gray-300 bg-white p-3 font-mono text-xs"
                rows={6}
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder={ui("settings.tenuvaultCloudBackupSetupPaste")}
                aria-label={ui("settings.setupOutput")}
              />
              {pasteError && <p role="alert" className="mt-2 text-sm text-red-600">{uiKnown(pasteError)}</p>}
              <div className="mt-3 flex gap-2">
                <Button size="sm" disabled={!pasted.trim()} onClick={() => void applyPaste()}>
                  <CalendarClock className="mr-2 h-4 w-4" /> {ui("settings.saveCloudSetup")}
                </Button>
                {replacing && <Button variant="outline" size="sm" onClick={() => setReplacing(false)}>{ui("common.cancel")}</Button>}
              </div>
            </li>
          </ol>
        </div>
      )}
    </div>
  )
}
