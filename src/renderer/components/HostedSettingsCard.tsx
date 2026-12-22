import { UiText, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useNavigate } from "react-router-dom"
import { useEffect, useId, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import type { HostedSettingsState, RetentionReview } from "../../shared/hosted-settings"
import { relativeTime } from "../features/sync/model"
import { bridge } from "../lib/bridge"
import { SharedSetupNotice, waitingForSharedAccess } from "./SharedSetupNotice"
import { Switch } from "./Switch"

const SYNC_LABEL = uiSource("settings.syncSettingsWithOtherAdmins")
const periodText = (days: number) => days === 0 ? uiText("settings.keepEverything") : uiText("settings.countDays", { count: days })
export const SETTINGS_FILE_SECTION_ID = "settings-file-transfer"

export function HostedSettingsStatus({ state, onRetry }: { state: HostedSettingsState | undefined; onRetry: () => void }) {
  const ui = useUiText()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (state?.phase !== "synced") return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [state?.phase])
  if (state?.phase === "synced" && state.notice) return <p role="status" className="text-sm text-orange-700 dark:text-orange-300">{uiKnown(state.notice)}</p>
  if (state?.phase === "synced" && waitingForSharedAccess(state)) return null
  return (
    <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
      {!state && ui("settings.checkingSyncStatus")}
      {state?.phase === "idle" && <><span className="size-2 shrink-0 rounded-full bg-muted-foreground" aria-hidden="true" />{uiKnown(state.notice) ?? (state.enabled ? ui("settings.waitingToSync") : ui("settings.syncIsOffInThis"))}</>}
      {state?.phase === "not-available" && <span>{ui("settings.hostedSyncIsNotAvailable", { notice: uiKnown(state.notice) })}</span>}
      {state?.phase === "syncing" && <><Loader2 className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />{ui("settings.synchronizingSettings")}</>}
      {state?.phase === "synced" && <><span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" /><span>{state.retentionReview ? ui("settings.reviewRetention") : ui("settings.settingsInSync")}{state.updatedAt && <> <UiText id="settings.updatedUpdatedAt" values={{ updatedAt: relativeTime(state.updatedAt, Math.max(now, Date.parse(state.updatedAt))) }} components={{ time: <time dateTime={state.updatedAt} /> }} /></>}</span></>}
      {state?.phase === "error" && <>
        <span className="text-destructive">{uiKnown(state.error?.message)}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>{ui("common.tryAgain")}</Button>
      </>}
    </div>
  )
}

export function HostedSettingsCard({ active, requestedTenant }: { active: boolean; requestedTenant?: string | null }) {
  const ui = useUiText()
  const navigate = useNavigate()
  const tenants = useTenants().flatMap(tenant => tenant.credentials?.tenantId
    ? [{ id: tenant.credentials.tenantId.toLowerCase(), name: tenant.name }]
    : [])
  const [selection, setSelection] = useState("")
  useEffect(() => { if (requestedTenant) setSelection(requestedTenant) }, [requestedTenant])
  const tenant = tenants.find(({ id }) => id === (selection || requestedTenant)) ?? tenants[0]
  const tenantId = tenant?.id
  const tenantSelectId = useId()
  const [statuses, setStatuses] = useState<Record<string, HostedSettingsState>>({})
  const [confirmation, setConfirmation] = useState<{ tenantId: string; action: "stop" | "claim" }>()
  const [approval, setApproval] = useState<{ tenantId: string; review: RetentionReview }>()
  const [busy, setBusy] = useState<string>()
  const state = tenantId ? statuses[tenantId] : undefined
  const review = state?.retentionReview
  const affected = tenants.map(({ name, id }) => name || id).join(", ")
  const api = bridge.hostedSettings
  const setStatus = (next: HostedSettingsState) => setStatuses((current) => ({ ...current, [next.tenantId]: next }))
  const failed = (id: string, error: unknown) => setStatuses((current) => ({
    ...current,
    [id]: {
      tenantId: id, enabled: current[id]?.enabled ?? false, sharing: current[id]?.sharing ?? false,
      phase: "error", error: { kind: "local", message: error instanceof Error ? error.message : ui("settings.couldNotCheckSharedSettings") },
    },
  }))
  useEffect(() => {
    if (!active) setConfirmation(undefined)
    setApproval(undefined)
  }, [active, tenantId, review?.localDays, review?.sharedDays])
  useEffect(() => {
    if (!active || !tenantId || !api) return
    let cancelled = false
    let changed = false
    const unsubscribe = api.onChanged((next) => {
      if (next.tenantId !== tenantId) return
      changed = true
      setStatus(next)
    })
    void api.state(tenantId).then(
      (next) => { if (!cancelled && !changed) setStatus(next) },
      (error: unknown) => { if (!cancelled && !changed) failed(tenantId, error) },
    )
    return () => { cancelled = true; unsubscribe() }
  }, [active, api, tenantId])

  const run = async (id: string, operation: () => Promise<void>) => {
    setBusy(id)
    try { await operation() }
    catch (error) { failed(id, error) }
    finally { setBusy((current) => current === id ? undefined : current) }
  }
  const inFlight = busy === tenantId || state?.phase === "syncing"

  return (
    <Card id="hosted-settings" className="scroll-mt-4">
      <CardHeader className="py-4">
        <CardTitle>{ui("settings.shareSettingsWithYourTenants")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 pb-4">
        {tenant && tenants.length > 1 && <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor={tenantSelectId} className="font-medium">{ui("common.tenant")}</label>
          <select id={tenantSelectId} className="min-w-0 max-w-full rounded-lg border bg-background px-2 py-1 text-foreground" value={tenant.id} onChange={(event) => setSelection(event.target.value)}>
            {tenants.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>}
        <div className="@container">
          <div className="grid gap-2 @min-[680px]:grid-cols-2">
            <section className="space-y-2 rounded-xl border px-4 py-3">
              <h3 className="text-sm font-semibold">{ui("settings.hostedByTenuvault")}</h3>
              <p className="text-sm text-muted-foreground"><UiText id="settings.optionalAndOffByDefault" components={{ strong: <strong /> }} /></p>
              <p className="text-sm text-muted-foreground">{ui("settings.tenantSettingsAndBackupRetention")}</p>
              {tenantId && api ? <>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-medium">{ui(SYNC_LABEL)}</span>
                  <Switch label={ui(SYNC_LABEL)} checked={state?.enabled ?? false} disabled={!state || inFlight} onChange={(enabled) => void run(tenantId, () => api.setEnabled(tenantId, enabled))} />
                </div>
                <HostedSettingsStatus state={state} onRetry={() => void run(tenantId, () => api.retry(tenantId))} />
                {review && <div role="status" className="space-y-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
                  <p className="font-medium">{ui("settings.theSharedPeriodIsShorter")}</p>
                  <p>{ui("settings.sharedSharedDaysThisComputer", { sharedDays: periodText(review.sharedDays), localDays: periodText(review.localDays) })}</p>
                  <p className="break-words">{ui("settings.applyingItDeletesOlderBackups", { affected })}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={inFlight} onClick={() => setApproval({ tenantId, review })}>{ui("settings.applyShorterPeriod")}</Button>
                    <Button type="button" size="sm" disabled={inFlight} onClick={() => void run(tenantId, () => api.resolveRetention(tenantId, review, "keep"))}>{ui("settings.keepMyPeriod")}</Button>
                  </div>
                </div>}
                {state?.otherScheduleOwnerSince && !state.alternate && <div className="space-y-1 text-sm text-muted-foreground">
                  {!state.enabled && <p>{ui("settings.pausedAnotherComputerRunsThis")}</p>}
                  <p><UiText id="settings.runsOnAnotherAdminsTenuvault" values={{ otherScheduleOwnerSince: new Date(state.otherScheduleOwnerSince).toLocaleDateString(uiLocale()) }} components={{ time: <time dateTime={state.otherScheduleOwnerSince} /> }} /></p>
                  <Button type="button" size="sm" variant="outline" disabled={!state.enabled || inFlight || waitingForSharedAccess(state) || state.alternate} onClick={() => setConfirmation({ tenantId, action: "claim" })}>{ui("settings.runTheScheduleHereInstead")}</Button>
                </div>}
                <SharedSetupNotice key={tenantId} state={state} tenantId={tenantId} onDifferent={async () => {
                  await api.useDifferentSetup(tenantId, true)
                  void navigate(state?.needsAccess?.storage ? `/portal/settings?section=signin&storage=${tenantId}`
                    : `/portal/backup?tenant=${tenantId}&tab=schedule&runner=azure`)
                }} />
                {state?.enabled || state?.sharing ? <div className="flex flex-wrap items-center gap-2">
                  {state.enabled
                    ? <Button type="button" size="sm" variant="outline" disabled={inFlight} onClick={() => void run(tenantId, () => api.sync(tenantId))}>{ui("settings.syncNow")}</Button>
                    : <Button type="button" size="sm" variant="outline" disabled={inFlight} onClick={() => void run(tenantId, () => api.refreshOwner(tenantId))}>{ui("settings.checkScheduleOwner")}</Button>}
                  {state.sharing && <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 max-w-full whitespace-normal text-left text-destructive" disabled={inFlight} aria-label={ui("settings.stopSharingForEveryoneIn")} onClick={() => setConfirmation({ tenantId, action: "stop" })}>{ui("settings.stopSharingForEveryone")}</Button>}
                </div> : null}
              </> : <p className="text-sm text-muted-foreground">{ui("settings.signInToATenant")}</p>}
            </section>
            <section className="space-y-2 rounded-xl border px-4 py-3">
              <h3 className="text-sm font-semibold">{ui("settings.customerControlledImportAndExport")}</h3>
              <p className="text-sm text-muted-foreground">{ui("settings.youKeepTheSettingsFile")}</p>
              <Button asChild size="sm" variant="outline">
                <a href={`#${SETTINGS_FILE_SECTION_ID}`} onClick={(event) => {
                  event.preventDefault()
                  const section = document.getElementById(SETTINGS_FILE_SECTION_ID)
                  section?.focus({ preventScroll: true })
                  section?.scrollIntoView?.({ block: "start" })
                }}>{ui("settings.goToImportAndExport")}</a>
              </Button>
            </section>
          </div>
        </div>
        <ul className="space-y-1 text-sm text-muted-foreground">
          <li><UiText id="settings.sharedBackupRetentionServicesBackup" components={{ span: <span className="font-medium text-foreground" /> }} /></li>
          <li><UiText id="settings.onThisComputerAppearancePdf" components={{ span: <span className="font-medium text-foreground" /> }} /></li>
          <li><UiText id="settings.excludedBackupContentsKeysCredentials" components={{ span: <span className="font-medium text-foreground" /> }} /></li>
          <li>{ui("settings.tenuvaultStoresTheseSettingsIn")}</li>
        </ul>
      </CardContent>
      {approval && <Dialog open={active} onOpenChange={open => { if (!open) setApproval(undefined) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{ui("settings.applyShorterPeriod2")}</DialogTitle>
            <DialogDescription>{ui("settings.keepsBackupsForAShorter", { count: approval.review.sharedDays, affected })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setApproval(undefined)}>{ui("common.cancel")}</Button>
            <Button type="button" variant="destructive" disabled={inFlight} onClick={() => {
              void run(approval.tenantId, () => api.resolveRetention(approval.tenantId, approval.review, "apply"))
              setApproval(undefined)
            }}>{ui("settings.applyShorterPeriod")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      <Dialog open={active && Boolean(confirmation)} onOpenChange={(open) => { if (!open) setConfirmation(undefined) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirmation?.action === "claim" ? ui("settings.runTheSharedScheduleHere") : ui("settings.stopSharingForEveryoneInThis")}</DialogTitle>
            <DialogDescription>{confirmation?.action === "claim"
              ? ui("settings.theScheduleWillStopRunning")
              : ui("settings.tenuvaultWillDeleteTheSettings")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmation(undefined)}>{ui("common.cancel")}</Button>
            <Button type="button" variant={confirmation?.action === "claim" ? "default" : "destructive"} disabled={inFlight} onClick={() => {
              if (confirmation && api) {
                const { tenantId, action } = confirmation
                void run(tenantId, () => action === "claim" ? api.claimSchedule(tenantId) : api.stopSharing(tenantId))
                setConfirmation(undefined)
              }
            }}>{confirmation?.action === "claim" ? ui("settings.runTheScheduleHere") : ui("settings.stopSharing")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
