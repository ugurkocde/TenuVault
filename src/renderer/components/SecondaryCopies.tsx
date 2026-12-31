import { ACCESS_ERRORS } from "../../shared/managed-access"
import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { CloudUpload } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { unfinishedCopies, type BucketStatus, type CopyAction, type CopyStatus } from "../../shared/managed-backup"
import { allowsSecondaryCopies } from "../../shared/plans"
import { tenantLicense, tenantPlan, useLicense } from "../lib/license"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"
import { CopyDetails } from "./CopyDetails"
import { CopyRecovery, OfflineCopyRecovery, field, newS3, S3Fields } from "./CopyRecovery"

function BucketDetails({ status }: { status: BucketStatus }) {
  const ui = useUiText()
  const enabled = ui("settings.bucketEnabled"), disabled = ui("settings.bucketDisabled"), unknown = ui("common.unavailable")
  return <div role="status" className="flex flex-wrap gap-x-4 gap-y-1">
    <span>{ui("settings.bucketVersioning")} · {status.versioning === "enabled" ? enabled : status.versioning === "disabled" ? disabled
      : status.versioning === "suspended" ? ui("settings.bucketSuspended") : unknown}</span>
    <span>{ui("settings.objectLock")} · {status.objectLock === undefined ? unknown : status.objectLock ? enabled : disabled}</span>
    {status.retainUntil && <span>{ui("settings.catalogRetained", { date: new Date(status.retainUntil).toLocaleString(uiLocale()) })}</span>}
    <p className="w-full text-muted-foreground">{ui("settings.s3Retention")}</p>
    {status.expiresAt && <span>{ui("settings.catalogExpires", { date: new Date(status.expiresAt).toLocaleString(uiLocale()) })}</span>}
  </div>
}

function TenantCopies({ id, active }: { id: string; active: boolean }) {
  const ui = useUiText()
  const { reason, access } = useTenantAccess(id)
  const configReason = reason("config.edit")
  const rawReason = reason("raw.export")
  const { status } = useLicense()
  const canSend = allowsSecondaryCopies(tenantPlan(tenantLicense(status, id)))
  const [state, setState] = useState<CopyStatus>()
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const transferring = !!state?.pending
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const refresh = () => void bridge.backups.copies(id, { action: "status" }).then(next => {
      if (!cancelled) { setState(next); setError("") }
    }).catch(e => { if (!cancelled) setError(String(e)) })
    refresh()
    const timer = setInterval(refresh, transferring ? 1000 : 30000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [id, revision, active, transferring])
  const unavailable = access && !access.available && access.message !== ACCESS_ERRORS.denied
  if (!unavailable && configReason && rawReason) return <p role="status">{configReason} · {rawReason}</p>
  if (!state || !access || error.includes(ACCESS_ERRORS.denied)) return <p role="status">{error ? uiKnown(error) : ui("settings.checkingDestination")}</p>
  const destinations = state.destinations ?? (state.location ? [state] : [])
  const folders = destinations.filter(item => item.location?.kind === "folder").length
  const hasS3 = destinations.some(item => item.location?.kind === "s3")
  const refresh = () => setRevision(n => n + 1)
  return <fieldset disabled={!!error || unavailable} className="min-w-0 space-y-4 text-sm">
    {(error || unavailable) && <p role="status">{error ? uiKnown(error) : configReason}</p>}
    {status && !canSend && <p role="status" className="rounded-xl bg-muted p-3">{ui("settings.secondaryCopiesPlan")}</p>}
    {destinations.map(item => <Destination key={item.destinationId ?? item.location?.kind} id={id} canSend={canSend} state={item} refresh={refresh} />)}
    {(folders < 2 || !hasS3) && <Destination id={id} canSend={canSend} state={{ pending: 0, failed: 0 }} refresh={refresh}
      folders={folders} hasS3={hasS3} />}
  </fieldset>
}

function Destination({ id, state, refresh, folders = 0, hasS3 = false, canSend }: {
  id: string; state: CopyStatus; refresh: () => void; folders?: number; hasS3?: boolean; canSend: boolean
}) {
  const ui = useUiText()
  const { reason, access } = useTenantAccess(id)
  const configReason = reason("config.edit")
  const rawReason = reason("raw.export")
  const [busy, setBusy] = useState(false)
  const [s3, setS3] = useState(() => newS3(id))
  const [edit, setEdit] = useState(false)
  const [showS3, setShowS3] = useState(false)
  const [inspection, setInspection] = useState<CopyStatus>()
  const run = async (action: CopyAction) => {
    setBusy(true)
    try {
      const result = await bridge.backups.copies(id, state.destinationId ? { ...action, destinationId: state.destinationId } : action)
      if (result.indexSaved) toast(ui("settings.indexSaved"), "success")
      if (action.action === "inspect") setInspection(result)
      if (action.action === "s3" || action.action === "folder" || action.action === "disable" || action.action === "abandon") {
        if (!result.location) setS3(newS3(id))
        setEdit(false)
        setShowS3(false)
      }
      return result
    } catch (e) { toast(e instanceof Error ? e.message : String(e), "error") }
    finally { setBusy(false); refresh() }
  }
  const location = state.location
  const unfinished = unfinishedCopies(state)
  const locationKey = JSON.stringify(location)
  const bucket = inspection && JSON.stringify(inspection.location) === locationKey && inspection.lastObject === state.lastObject ? inspection.bucketStatus : undefined
  return <div hidden={!access?.available} className="space-y-4 text-sm">
    {location && !configReason && <div className="space-y-2 rounded-xl bg-muted p-4">
      <p className="break-all font-medium">{location.kind === "folder" ? location.root : "s3://" + location.bucket + "/" + location.prefix}</p>
      <p role="status">{state.lastVerified ? ui("settings.newestBackupLastBackupVerified", { lastBackup: state.lastBackup, verifiedAt: new Date(state.lastVerified).toLocaleString(uiLocale()) }) : ui("settings.noVerifiedCopiesYet")} · {ui("settings.countPending", { count: state.pending })}</p>
      <CopyDetails state={state} />
      {bucket && <BucketDetails status={bucket} />}
      {!!state.needsAttention && <p role="alert"><UiText id="settings.copiesAreFailingRetentionIs" values={{ needsAttention: state.needsAttention }} components={{ strong: <strong /> }} /></p>}
      {!!state.failed && !state.problem && <p role="alert">{ui("settings.checkPrimaryAndDestinationAccessTransfers")}</p>}
      {state.lastObject && <p>{ui("settings.saveTheRecoveryIndexBefore")}</p>}
      {state.problem && <p role="alert">{uiKnown(state.problem)}</p>}
      <div className="flex flex-wrap gap-2">
        {location.kind === "s3" && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ action: "inspect" })}>{ui("settings.checkBucket")}</Button>}
        <Button size="sm" variant="outline" disabled={!canSend || busy || !unfinished} onClick={() => void run({ action: "retry" })}>{ui("settings.retryNow")}</Button>
        <Button size="sm" variant="outline" disabled={!canSend || busy || !!unfinished} onClick={() => {
          setS3(location.kind === "s3" ? { ...location, format: location.format ?? "encrypted" } : newS3(id))
          setShowS3(false)
          setEdit(!edit)
        }}>{edit ? ui("common.cancel") : ui("settings.changeDestination")}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run({ action: unfinished ? "abandon" : "disable" })}>{unfinished ? ui("settings.discardPendingAndStop") : ui("settings.stopCopies")}</Button>
      </div>
    </div>}
    {canSend && (!configReason || !access?.available) && (!location || edit) && <>
      <p>{ui("settings.saveYourRecoveryKeyFirst")}</p>
      <div className="flex flex-wrap gap-2">
        {folders < 2 && location?.kind !== "s3" && <Button disabled={busy} size="sm" variant="outline" onClick={() => void run({ action: "folder" })}>{ui("settings.chooseFolderOrNetworkShare")}</Button>}
        {!hasS3 && location?.kind !== "folder" && <Button disabled={busy} size="sm" variant="outline" aria-expanded={showS3} onClick={() => setShowS3(!showS3)}>{ui("settings.amazonS3")}</Button>}
      </div>
      {!hasS3 && showS3 && <form className="space-y-3 rounded-xl border p-4" onSubmit={event => {
        event.preventDefault()
        void run({ action: "s3", location: s3 })
      }}>
        <S3Fields value={s3} onChange={setS3} enroll />
        <label className="block">{ui("settings.copyFormat")}
          <select className={field} value={s3.format} onChange={event => setS3({ ...s3, format: event.target.value === "json" ? "json" : "encrypted" })}>
            <option value="encrypted">{ui("settings.encryptedFormat")}</option>
            <option value="json">{ui("settings.jsonFormat")}</option>
          </select>
        </label>
        {s3.format === "json" && <p className="font-medium">{ui("settings.jsonAccess")}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>{ui("settings.reviewS3Destination")}</Button>
          <Button type="button" variant="ghost" onClick={() => setShowS3(false)}>{ui("common.cancel")}</Button>
        </div>
      </form>}
    </>}
    {state.lastObject && <Button size="sm" variant="outline" title={rawReason} disabled={!!rawReason || busy} onClick={() => void run({ action: "index" })}>{ui("settings.saveRecoveryIndex")}</Button>}
    {!rawReason && !folders && !hasS3 && <CopyRecovery key={locationKey} id={id} state={state} busy={busy} run={run} />}
  </div>
}

export function SecondaryCopies({ active, initialTenant }: { active: boolean; initialTenant?: string }) {
  const ui = useUiText()
  const tenants = useTenants().filter(t => t.credentials?.tenantId)
  const [selected, setSelected] = useState(initialTenant ?? "")
  const id = tenants.find(t => t.credentials!.tenantId === selected)?.credentials?.tenantId ?? tenants[0]?.credentials?.tenantId
  return <Card>
    <CardHeader className="p-7 pb-4">
      <CardTitle className="flex items-center gap-3 text-xl font-medium"><CloudUpload className="size-5" />{ui("settings.secondaryCopies")}</CardTitle>
      <CardDescription>{ui("settings.proAndMspCanSend")}</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4 px-7 pb-7">
      {id && <><label className="block text-sm">{ui("common.tenant")}<select className={field} value={id} onChange={e => setSelected(e.target.value)}>
        {tenants.map(t => <option key={t.id} value={t.credentials!.tenantId}>{t.name}</option>)}
      </select></label>
      <TenantCopies key={id} id={id} active={active} /></>}
      <details className="space-y-3 text-sm" open={!id || undefined}>
        <summary className="cursor-pointer font-medium">{ui("settings.offlineRecovery")}</summary>
        <OfflineCopyRecovery />
      </details>
    </CardContent>
  </Card>
}
