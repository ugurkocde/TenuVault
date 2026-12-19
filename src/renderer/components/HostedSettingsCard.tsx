import { useNavigate } from "react-router-dom"
import { useEffect, useId, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { retentionPeriod, retentionWarning } from "../../shared/settings-transfer"
import { OTHER_SCHEDULE_OWNER, type HostedSettingsState, type RetentionReview } from "../../shared/hosted-settings"
import { relativeTime } from "../features/sync/model"
import { bridge } from "../lib/bridge"
import { SharedSetupNotice, waitingForSharedAccess } from "./SharedSetupNotice"
import { Switch } from "./Switch"

const SYNC_LABEL = "Sync settings with other admins in this tenant"
export const SETTINGS_FILE_SECTION_ID = "settings-file-transfer"

export function HostedSettingsStatus({ state, onRetry }: { state: HostedSettingsState | undefined; onRetry: () => void }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (state?.phase !== "synced") return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [state?.phase])
  if (state?.phase === "synced" && state.notice) return <p role="status" className="text-sm text-orange-700 dark:text-orange-300">{state.notice}</p>
  if (state?.phase === "synced" && waitingForSharedAccess(state)) return null
  return (
    <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
      {!state && "Checking sync status…"}
      {state?.phase === "idle" && <><span className="size-2 shrink-0 rounded-full bg-muted-foreground" aria-hidden="true" />{state.notice ?? (state.enabled ? "Waiting to sync" : "Sync is off in this profile")}</>}
      {state?.phase === "not-available" && <span>Hosted sync is not available for this tenant. {state.notice}</span>}
      {state?.phase === "syncing" && <><Loader2 className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />Synchronizing settings</>}
      {state?.phase === "synced" && <><span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" /><span>{state.retentionReview ? "Review retention" : "Settings in sync"}{state.updatedAt && <> · updated <time dateTime={state.updatedAt}>{relativeTime(state.updatedAt, Math.max(now, Date.parse(state.updatedAt)))}</time></>}</span></>}
      {state?.phase === "error" && <>
        <span className="text-destructive">{state.error?.message}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>Try again</Button>
      </>}
    </div>
  )
}

export function HostedSettingsCard({ active, requestedTenant }: { active: boolean; requestedTenant?: string | null }) {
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
      phase: "error", error: { kind: "local", message: error instanceof Error ? error.message : "Could not check shared settings." },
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
        <CardTitle>Share settings with your tenant&apos;s admins</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 pb-4">
        {tenant && tenants.length > 1 && <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor={tenantSelectId} className="font-medium">Tenant</label>
          <select id={tenantSelectId} className="min-w-0 max-w-full rounded-lg border bg-background px-2 py-1 text-foreground" value={tenant.id} onChange={(event) => setSelection(event.target.value)}>
            {tenants.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>}
        <div className="@container">
          <div className="grid gap-2 @min-[680px]:grid-cols-2">
            <section className="space-y-2 rounded-xl border px-4 py-3">
              <h3 className="text-sm font-semibold">Hosted by TenuVault</h3>
              <p className="text-sm text-muted-foreground"><strong>Optional and off by default for each tenant.</strong> TenuVault checks for shared settings at sign-in. The first upload happens after an admin turns on sharing.</p>
              <p className="text-sm text-muted-foreground">Tenant settings and backup retention sync automatically when a Global Administrator or Intune Administrator signs in to the same tenant, including on a new device. Shorter retention periods require your approval. Turn off the switch to stop syncing in this profile.</p>
              {tenantId && api ? <>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-medium">{SYNC_LABEL}</span>
                  <Switch label={SYNC_LABEL} checked={state?.enabled ?? false} disabled={!state || inFlight} onChange={(enabled) => void run(tenantId, () => api.setEnabled(tenantId, enabled))} />
                </div>
                <HostedSettingsStatus state={state} onRetry={() => void run(tenantId, () => api.retry(tenantId))} />
                {review && <div role="status" className="space-y-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
                  <p className="font-medium">The shared period is shorter</p>
                  <p>Shared: {retentionPeriod(review.sharedDays)}. This computer: {retentionPeriod(review.localDays)}.</p>
                  <p className="break-words">Applying it deletes older backups after each tenant’s next complete backup. Affected tenants: {affected}.</p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={inFlight} onClick={() => setApproval({ tenantId, review })}>Apply shorter period</Button>
                    <Button type="button" size="sm" disabled={inFlight} onClick={() => void run(tenantId, () => api.resolveRetention(tenantId, review, "keep"))}>Keep my period</Button>
                  </div>
                </div>}
                {state?.otherScheduleOwnerSince && !state.alternate && <div className="space-y-1 text-sm text-muted-foreground">
                  {!state.enabled && <p>{OTHER_SCHEDULE_OWNER}. Turn sync on to take over the schedule, or stop sharing for everyone.</p>}
                  <p>Runs on another admin&apos;s TenuVault since <time dateTime={state.otherScheduleOwnerSince}>{new Date(state.otherScheduleOwnerSince).toLocaleDateString()}</time></p>
                  <Button type="button" size="sm" variant="outline" disabled={!state.enabled || inFlight || waitingForSharedAccess(state) || state.alternate} onClick={() => setConfirmation({ tenantId, action: "claim" })}>Run the schedule here instead</Button>
                </div>}
                <SharedSetupNotice key={tenantId} state={state} tenantId={tenantId} onDifferent={async () => {
                  await api.useDifferentSetup(tenantId, true)
                  void navigate(state?.needsAccess?.storage ? `/portal/settings?section=signin&storage=${tenantId}`
                    : `/portal/backup?tenant=${tenantId}&tab=schedule&runner=azure`)
                }} />
                {state?.enabled || state?.sharing ? <div className="flex flex-wrap items-center gap-2">
                  {state.enabled
                    ? <Button type="button" size="sm" variant="outline" disabled={inFlight} onClick={() => void run(tenantId, () => api.sync(tenantId))}>Sync now</Button>
                    : <Button type="button" size="sm" variant="outline" disabled={inFlight} onClick={() => void run(tenantId, () => api.refreshOwner(tenantId))}>Check schedule owner</Button>}
                  {state.sharing && <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 max-w-full whitespace-normal text-left text-destructive" disabled={inFlight} aria-label="Stop sharing for everyone in this tenant" onClick={() => setConfirmation({ tenantId, action: "stop" })}>Stop sharing for everyone…</Button>}
                </div> : null}
              </> : <p className="text-sm text-muted-foreground">Sign in to a tenant to share settings.</p>}
            </section>
            <section className="space-y-2 rounded-xl border px-4 py-3">
              <h3 className="text-sm font-semibold">Customer-controlled: Import and export</h3>
              <p className="text-sm text-muted-foreground">You keep the settings file and send it to other admins yourself.</p>
              <Button asChild size="sm" variant="outline">
                <a href={`#${SETTINGS_FILE_SECTION_ID}`} onClick={(event) => {
                  event.preventDefault()
                  const section = document.getElementById(SETTINGS_FILE_SECTION_ID)
                  section?.focus({ preventScroll: true })
                  section?.scrollIntoView?.({ block: "start" })
                }}>Go to Import and export</a>
              </Button>
            </section>
          </div>
        </div>
        <ul className="space-y-1 text-sm text-muted-foreground">
          <li><span className="font-medium text-foreground">Shared.</span> Backup retention, services, backup and alert settings, and Azure storage and runbook details.</li>
          <li><span className="font-medium text-foreground">On this computer.</span> Appearance, PDF branding, automatic updates and whether TenuVault keeps running in the background.</li>
          <li><span className="font-medium text-foreground">Excluded.</span> Backup contents, keys, credentials, alert addresses and secrets, local paths, start at login, and nightly builds.</li>
          <li>TenuVault stores these settings in Ireland (EU) and can read them.</li>
        </ul>
      </CardContent>
      {approval && <Dialog open={active} onOpenChange={open => { if (!open) setApproval(undefined) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Apply shorter period?</DialogTitle>
            <DialogDescription>{retentionWarning(approval.review.sharedDays)} Affected tenants: {affected}.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setApproval(undefined)}>Cancel</Button>
            <Button type="button" variant="destructive" disabled={inFlight} onClick={() => {
              void run(approval.tenantId, () => api.resolveRetention(approval.tenantId, approval.review, "apply"))
              setApproval(undefined)
            }}>Apply shorter period</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      <Dialog open={active && Boolean(confirmation)} onOpenChange={(open) => { if (!open) setConfirmation(undefined) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirmation?.action === "claim" ? "Run the shared schedule here?" : "Stop sharing for everyone in this tenant?"}</DialogTitle>
            <DialogDescription>{confirmation?.action === "claim"
              ? "The schedule will stop running on the other admin’s TenuVault. This profile will become the schedule owner."
              : "TenuVault will delete the settings it stores for this tenant. Settings already applied on each computer stay there."}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmation(undefined)}>Cancel</Button>
            <Button type="button" variant={confirmation?.action === "claim" ? "default" : "destructive"} disabled={inFlight} onClick={() => {
              if (confirmation && api) {
                const { tenantId, action } = confirmation
                void run(tenantId, () => action === "claim" ? api.claimSchedule(tenantId) : api.stopSharing(tenantId))
                setConfirmation(undefined)
              }
            }}>{confirmation?.action === "claim" ? "Run the schedule here" : "Stop sharing"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
