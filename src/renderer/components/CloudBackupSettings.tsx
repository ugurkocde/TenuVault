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
import { bridge } from "../lib/bridge"
import type { CloudBackupState } from "../lib/cloud-backup"
import { describeCloudSchedule, describeRecurrence, formatWhen } from "../lib/schedules"
import { toast } from "../lib/toast"
import { UpgradeNote } from "./UpgradeNote"

/** One month with the days a backup runs marked, starting with the month of the next run. */
function RunsCalendar({ runs, timeZone, hourly }: { runs: Date[]; timeZone: string; hourly: boolean }) {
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
        {start.toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" })}
      </p>
      <div className="mt-3 grid grid-cols-7 gap-1 text-center text-xs">
        {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((day) => (
          <span key={day} className="py-1 text-gray-400">{day}</span>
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
            Next: {formatWhen(run.toISOString(), timeZone, false)}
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
export function CloudBackupSettings({ tenant, community, cloud, scopeVersion = 0 }: { tenant: Tenant | null | undefined; community: boolean; cloud: CloudBackupState; scopeVersion?: number }) {
  const tenantId = tenant?.credentials?.tenantId ?? ""
  const sharedSetup = useHostedSetup(tenantId)
  const tenantName = tenant?.name ?? "this tenant"
  const storageAccount = tenant?.resources?.storageAccountName ?? ""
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
      toast(`Copying failed: ${error instanceof Error ? error.message : String(error)}`, "error")
    }
  }
  const copyButton = (key: string, label: string, text: string) => (
    <Button variant="outline" size="sm" onClick={() => void copy(key, text)}>
      {copied === key ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
      {copied === key ? "Copied" : label}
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
      changeReport: changeReport === "keep" ? undefined : changeReport,
      withoutActors,
      tenantName: tenant?.name,
      resourceGroup: tenant?.resources?.resourceGroupName || undefined,
      location: tenant?.resources?.resourceGroupLocation || undefined,
      subscriptionId: tenant?.resources?.subscriptionId || undefined,
    })
    return preset === "custom" ? `${base} -ExcludedFolders "${excluded.join(",")}"` : base
  }, [localStorage, checked.schedule, storageAccount, timeZone, preset, excluded, changeReport, withoutActors, tenant])

  const applyPaste = async () => {
    const config = parseCloudSetup(pasted)
    if (!config) {
      setPasteError("That does not look like the setup output. Copy the whole block between the two marker lines, or the template's pasteIntoTenuVault output.")
      return
    }
    if (config.tenantId !== tenantId.toLowerCase()) {
      setPasteError(`That setup is for another tenant (${config.tenantId}), not ${tenantName}.`)
      return
    }
    setPasteError(null)
    try {
      await cloud.save(config)
    } catch (error) {
      setPasteError(`The setup could not be saved on this computer: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    setReplacing(false)
    setPasted("")
    toast(config.linked ? "Cloud backups recorded for this tenant." : "Cloud setup recorded. Its schedule is not linked yet.", "success")
  }

  const forget = async () => {
    try {
      await cloud.clear()
    } catch (error) {
      toast(`The cloud setup could not be removed: ${error instanceof Error ? error.message : String(error)}`, "error")
    }
  }

  const config = cloud.config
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
    return <p role="status" aria-live="polite" className="text-sm text-muted-foreground">Checking for a shared backup setup…</p>
  }
  return (
    <div className="space-y-5">
      <SharedSetupNotice state={sharedSetup} tenantId={tenantId} />
      <NoticeCard summary={`Run scheduled backups for ${tenantName} in Azure.`}
        details="The runbook runs in your Azure Automation account with a managed identity. Backups appear in Backup History and Azure encrypts them at rest." />

      {community && <UpgradeNote feature="azureStorage" />}
      {!community && localStorage && <NoticeCard summary="The Azure runner needs Azure backup storage."
        details="Choose an Azure storage account in step 1, then set up the cloud runner for that account." />}

      {config && !replacing ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <div className="space-y-4 text-sm text-gray-700">
            <dl className="space-y-3">
              <div>
                <dt className="text-xs text-gray-500">Runs in Azure</dt>
                <dd className="mt-0.5 text-base text-gray-900">{describeCloudSchedule(config)}</dd>
                <dd className="text-xs text-gray-500">
                  Automation account {config.automationAccount} ({config.resourceGroup}), schedule {config.scheduleName}.
                  Backups go to {config.storageAccount}. The runbook cannot delete backups; retention runs on the next
                  desktop backup made with an admin's sign-in.
                </dd>
              </div>
              <div>
                <dt className="text-xs text-gray-500">Last cloud backup</dt>
                <dd className="mt-0.5 flex items-start gap-2 text-base text-gray-900">
                  {cloud.statusError ? (
                    <NoticeCard summary="The last cloud run could not be read." tone="error" details={cloud.statusError} />
                  ) : cloud.status ? (
                    <>
                      {cloud.status.lastStatus === "Success"
                        ? <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-green-600" aria-hidden="true" />
                        : <AlertCircle className={`mt-0.5 h-4 w-4 flex-shrink-0 ${cloud.status.lastStatus === "Failed" ? "text-red-600" : "text-amber-600"}`} aria-hidden="true" />}
                      <span>
                        {formatWhen(cloud.status.lastRunAt)}
                        <span className="block text-xs text-gray-500">
                          {cloud.status.lastMessage} Runbook {cloud.status.runbookVersion}.
                        </span>
                      </span>
                    </>
                  ) : (
                    "None reported yet"
                  )}
                </dd>
              </div>
            </dl>
            {(storageMoved || oldRunbook || !config.linked) && <NoticeCard
              tone={storageMoved || oldRunbook ? "warning" : "neutral"}
              summary={storageMoved ? "The Azure runner writes to a different storage account."
                : oldRunbook ? "Update the Azure backup runbook." : "The Azure runner's managed identity needs access."}
              action={<button type="button" className={noticeActionClass} onClick={() => void bridge.app.openExternal(CLOUD_BACKUP_GUIDE_URL)}>Open cloud backup guide</button>}
              details={<>
                {storageMoved && <p>The runner writes to {config.storageAccount}, but this tenant uses {storageAccount}. Run setup again for the new account or change storage back in step 1.</p>}
                {oldRunbook && audit && (cloudRunbookNeedsUpgrade(audit.runbookVersion, PLAIN_CLOUD_RUNBOOK)
                  ? <p>The runner uses runbook {audit.runbookVersion}, which encrypts backups with the recovery key from Key Vault. Run setup again with the same values. Keep the Key Vault while any TenuVault setup still has a TenuVaultKeyVault variable. Use the recovery key to read older backups.</p>
                  : <p>The runner uses runbook {audit.runbookVersion}. Run the setup script again with the same values to update the runbook and include the latest Intune types in scheduled backups.</p>)}
                {!config.linked && <p>A Global Administrator must assign the missing roles to the managed identity. Then run setup again to link the schedule. The cloud backup guide has the request text.</p>}
              </>} />}
            {auditNeedsReview && <NoticeCard
              tone={audit.auditReceiptFailed ? "error" : auditEventCount > 0 ? "warning" : "neutral"}
              summary={audit.auditReceiptFailed ? "The last Azure backup audit receipt could not be saved."
                : auditEventCount > 0 ? `At least ${auditEventCount} Azure audit events are pending delivery.` : "Azure audit recording needs review."}
              details={<>
                {!audit.auditCapability && <p>Run cloud setup again to enable audit recording for future runs.</p>}
                {(audit.auditStatusUnavailable || audit.auditReceiptFailed) && <p>Check the Automation job output for audit delivery status and receipt errors.</p>}
                {!!audit.auditPending && <p>At least {audit.auditPending} cloud audit events are pending delivery.</p>}
                {audit.auditScanIncomplete && <p>The latest cloud run checked part of the audit receipt history.</p>}
                {!!audit.auditOlderPending && <p>{audit.auditOlderPending} older audit receipts need operator replay with REPLAYOLDERAUDIT.</p>}
                {audit.auditOlderUnchecked && <p>Run REPLAYOLDERAUDIT to check older audit receipts.</p>}
              </>} />}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void bridge.app.openExternal(cloudSchedulePortalUrl(config))}>
                <ExternalLink className="mr-2 h-4 w-4" /> Open schedule in Azure
              </Button>
              <Button variant="outline" size="sm" onClick={cloud.refresh}>
                <RefreshCw className="mr-2 h-4 w-4" /> Refresh status
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setReplacing(true)}>Update from setup output</Button>
              <Button variant="ghost" size="sm" onClick={() => void forget()}>
                <Trash2 className="mr-2 h-4 w-4" /> Forget on this computer
              </Button>
            </div>
            <p className="text-xs text-gray-500">
              Changing the time, scope or storage happens in Azure: run the setup script again with the new values and
              paste its output here. Forgetting here only removes this computer's record; the Azure schedule keeps running.
            </p>
          </div>
          {runs.length > 0 ? <RunsCalendar runs={runs} timeZone={config.timeZone || computerZone} hourly={config.frequency === "interval"} /> : (
            <p className="self-start rounded-2xl border border-gray-100 p-4 text-sm text-gray-500">
              No upcoming runs to show{config.time ? "" : " (the pasted setup did not include the backup time)"}.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          <ol className="list-decimal space-y-3 pl-5 text-sm text-gray-700">
            <li>
              Pick when cloud backups run. What they cover follows this tenant's saved choice in step 2
              ({preset === "custom" ? `${excluded.length} types left out` : preset === "everything" ? "Everything" : "Everything except apps"}).
              <div className="mt-3 space-y-3">
                <label className="block space-y-1.5">
                  <span className="block font-medium text-gray-900">Setup method</span>
                  <select id="cloud-setup-method" className={select} value={setupMethod} onChange={event => setSetupMethod(event.target.value === "script" ? "script" : "template")}>
                    <option value="template">Deploy to Azure</option>
                    <option value="script">PowerShell setup script</option>
                  </select>
                </label>
                <ScheduleFields id="cloud" draft={visibleDraft} maxTimes={usingTemplate ? 1 : 4} onChange={changes => setDraft(previous => {
                  const next = { ...previous, ...changes }
                  if (usingTemplate && previous.times && changes.time !== undefined) next.times = [changes.time, ...previous.times.slice(1)]
                  return next
                })} />
                {checked.error && tenantId && <p role="alert" className="text-sm text-red-600">{checked.error}</p>}
                {checked.schedule && <p className="text-sm text-gray-500">{describeRecurrence({ ...checked.schedule, timeZone })}</p>}
                <div className="space-y-1.5">
                  <label htmlFor="cloud-change-report" className="block text-sm font-medium text-gray-900">Change report by email</label>
                  <select id="cloud-change-report" className={select} value={changeReport} onChange={(e) => setChangeReport(e.target.value as "keep" | "off" | "names" | "full")}>
                    <option value="keep">Keep the current choice (off for a new setup)</option>
                    <option value="off">Off</option>
                    <option value="names">Which settings changed</option>
                    <option value="full">With setting values</option>
                  </select>
                </div>
              </div>
              {(changeReport === "names" || changeReport === "full") && (
                <>
                  <label className="mt-3 flex items-center gap-2 text-sm text-gray-900">
                    <input type="checkbox" className="h-4 w-4" checked={withoutActors} onChange={(e) => setWithoutActors(e.target.checked)} />
                    Leave out who made each change
                  </label>
                  <p className="mt-2 max-w-2xl text-xs text-gray-500">
                    After every complete cloud backup, what changed since the previous one{withoutActors ? "" : ", and who changed it,"} is emailed as HTML and Markdown by the
                    Azure watcher, from its verified mailbox to its report recipients. Like the backups, the report is plain JSON in your storage account
                    until it is sent, and secret values are never included. Older sealed backups are skipped. See Change reports in the setup guide.
                  </p>
                </>
              )}
              {previewRuns.length > 0 && <div className="mt-4 max-w-sm"><RunsCalendar runs={previewRuns} timeZone={timeZone} hourly={draft.frequency === "interval"} /></div>}
            </li>
            <li>
              {usingTemplate
                ? "Enter the schedule choices above in the Azure template. Set the frequency, start time, time zone and any interval or day options. Also enter scope, changeReport and excludedFolders if applicable. The template outputs the roles to assign."
                : localStorage ? "Choose Azure backup storage to generate a setup command." : "Run the setup command alongside the setup script and runbook. The script creates the failure alert and can grant the required roles when a Global Administrator runs it."}
              <div className="mt-3 flex flex-wrap gap-2">
                {usingTemplate ? (
                  <Button size="sm" disabled={community || localStorage || !checked.schedule} onClick={() => void bridge.app.openExternal(deployToAzureUrl())}>
                    <Cloud className="mr-2 h-4 w-4" /> Deploy to Azure
                  </Button>
                ) : <>
                  {command && copyButton("command", "Copy setup command", command)}
                  {copyButton("setup", "Copy setup script", `# Save as New-TenuVaultCloudBackup.ps1, next to a runbooks folder holding Invoke-TenuVaultBackup.ps1\n# Guide: ${CLOUD_BACKUP_GUIDE_URL}\n\n${setupScript}`)}
                  {copyButton("runbook", "Copy runbook", `# Save as runbooks/Invoke-TenuVaultBackup.ps1 next to New-TenuVaultCloudBackup.ps1\n\n${runbookScript}`)}
                </>}
                <Button variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(CLOUD_BACKUP_GUIDE_URL)}>
                  <ExternalLink className="mr-2 h-4 w-4" /> Setup guide
                </Button>
              </div>
              {!usingTemplate && command && <code className="mt-3 block break-all rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{command}</code>}
              {!usingTemplate && command && <p className="mt-2 text-xs text-gray-500">
                Add <span className="font-mono">-AlertEmail you@contoso.com</span> to the command (or{" "}
                <span className="font-mono">-NoFailureAlert</span>). Neither path asks for the recovery key or creates a
                Key Vault.
              </p>}
            </li>
            <li>
              Paste the block the setup prints at the end (or the template's <span className="font-mono">pasteIntoTenuVault</span> output).
              TenuVault then shows the schedule, its next runs and the last cloud backup here.
              <textarea
                className="mt-3 w-full rounded-2xl border border-gray-300 bg-white p-3 font-mono text-xs"
                rows={6}
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder={"--- TenuVault cloud backup setup (paste into TenuVault) ---\ntenantId=...\n..."}
                aria-label="Setup output"
              />
              {pasteError && <p role="alert" className="mt-2 text-sm text-red-600">{pasteError}</p>}
              <div className="mt-3 flex gap-2">
                <Button size="sm" disabled={!pasted.trim()} onClick={() => void applyPaste()}>
                  <CalendarClock className="mr-2 h-4 w-4" /> Save cloud setup
                </Button>
                {replacing && <Button variant="outline" size="sm" onClick={() => setReplacing(false)}>Cancel</Button>}
              </div>
            </li>
          </ol>
        </div>
      )}
    </div>
  )
}
