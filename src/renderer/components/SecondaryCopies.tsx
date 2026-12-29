import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { CloudUpload } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { unfinishedCopies, type CopyAction, type CopyStatus, type S3Location } from "../../shared/managed-backup"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

const field = "w-full rounded-lg border bg-background px-3 py-2 text-sm"
const labels = { bucket: uiSource("settings.bucket"), region: uiSource("common.region"), owner: uiSource("settings.awsAccountId"), prefix: uiSource("settings.objectPrefix"), kmsKey: uiSource("settings.kmsKeyArnOptional") }

function TenantCopies({ id, active }: { id: string; active: boolean }) {
  const ui = useUiText()
  const { reason } = useTenantAccess(id)
  const [state, setState] = useState<CopyStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [s3, setS3] = useState<S3Location>({ kind: "s3", region: "", bucket: "", owner: "", prefix: "tenuvault/" + id, kmsKey: "" })
  const [object, setObject] = useState("")
  const [edit, setEdit] = useState(false)
  const [showS3, setShowS3] = useState(false)
  const [readOnly, setReadOnly] = useState(false)
  useEffect(() => {
    if (!active || busy) return
    let cancelled = false
    const refresh = () => void bridge.backups.copies(id, { action: "status" }).then(next => {
      if (!cancelled) { setState(next); setError("") }
    }).catch(e => { if (!cancelled) setError(String(e)) })
    refresh()
    const timer = setInterval(refresh, 30000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [id, busy, active])
  const run = async (action: CopyAction) => {
    setBusy(true)
    try {
      const result = await bridge.backups.copies(id, action)
      setState(result)
      setEdit(false)
      if (action.action !== "recover") setObject("")
    } catch (e) { toast(e instanceof Error ? e.message : String(e), "error") }
    finally { setBusy(false) }
  }
  if (error || !state) return <p role="status">{error ? uiKnown(error) : ui("settings.checkingDestination")}</p>
  const location = state.location
  const unfinished = unfinishedCopies(state)
  return <div className="space-y-4 text-sm">
    {location && <div className="space-y-2 rounded-xl bg-muted p-4">
      <p className="break-all font-medium">{location.kind === "folder" ? location.root : "s3://" + location.bucket + "/" + location.prefix}</p>
      <p role="status">{state.lastVerified ? ui("settings.newestBackupLastBackupVerified", { lastBackup: state.lastBackup, verifiedAt: new Date(state.lastVerified).toLocaleString(uiLocale()) }) : ui("settings.noVerifiedCopiesYet")} · {ui("settings.countPending", { count: state.pending })}</p>
      {!!state.needsAttention && <p role="alert"><UiText id="settings.copiesAreFailingRetentionIs" values={{ needsAttention: state.needsAttention }} components={{ strong: <strong /> }} /></p>}
      {!!state.failed && <p role="alert">{ui("settings.checkPrimaryAndDestinationAccessTransfers")}</p>}
      {state.lastObject && <p>{ui("settings.saveTheRecoveryIndexBefore")}</p>}
      {state.problem && <p role="alert">{uiKnown(state.problem)}</p>}
      <div className="flex flex-wrap gap-2">
        {state.lastObject && <Button size="sm" variant="outline" title={reason("raw.export")} disabled={!!reason("raw.export") || busy} onClick={() => void run({ action: "index" })}>{ui("settings.saveRecoveryIndex")}</Button>}
        <Button size="sm" variant="outline" title={reason("config.edit")} disabled={!!reason("config.edit") || busy || !unfinished} onClick={() => void run({ action: "retry" })}>{ui("settings.retryNow")}</Button>
        <Button size="sm" variant="outline" title={reason("config.edit")} disabled={!!reason("config.edit") || busy || !!unfinished} onClick={() => setEdit(!edit)}>{edit ? ui("common.cancel") : ui("settings.changeDestination")}</Button>
        <Button size="sm" variant="ghost" title={reason("config.edit")} disabled={!!reason("config.edit") || busy} onClick={() => void run({ action: unfinished ? "abandon" : "disable" })}>{unfinished ? ui("settings.discardPendingAndStop") : ui("settings.stopCopies")}</Button>
      </div>
    </div>}
    {(!location || edit) && <>
      <p>{ui("settings.saveYourRecoveryKeyFirst")}</p>
      <div className="flex flex-wrap gap-2">
        <Button title={reason("config.edit")} disabled={!!reason("config.edit") || busy} size="sm" variant="outline" onClick={() => void run({ action: "folder" })}>{ui("settings.chooseFolderOrNetworkShare")}</Button>
        <Button title={reason("config.edit")} disabled={!!reason("config.edit") || busy} size="sm" variant="outline" aria-expanded={showS3} onClick={() => { setShowS3(!showS3 || readOnly); setReadOnly(false) }}>{ui("settings.amazonS3")}</Button>
      </div>
    </>}
    <Button size="sm" variant="outline" title={reason("raw.export")} disabled={!!reason("raw.export") || busy} onClick={() => { setShowS3(true); setReadOnly(true) }}>{ui("settings.recoverFromAmazonS3")}</Button>
      {showS3 && (readOnly || !location || edit) && <form className="grid gap-3 md:grid-cols-2" onSubmit={event => { event.preventDefault(); void run(readOnly ? { action: "recover", name: object, backup: "", source: s3 } : { action: "s3", location: s3 }) }}>
        <p className="md:col-span-2">{ui("settings.usesTheAwsSdkCredentials")}{" "}{readOnly ? ui("settings.useTheDestinationAndTvc") : ui("settings.grantReadAndWriteAccess")}{" "}{ui("settings.neverEnterAccessKeysHere")}</p>
        {(Object.keys(labels) as Array<keyof typeof labels>).filter(key => !readOnly || key !== "kmsKey").map(key => <label key={key} className="space-y-1">
          <span>{ui(labels[key])}</span>
          <input className={field} required={key !== "kmsKey"} value={s3[key]} onChange={event => setS3({ ...s3, [key]: event.target.value.trim() })} />
        </label>)}
        {readOnly && <label>{ui("settings.recoveryFile")}<input required className={field} value={object} placeholder={ui("settings.fileNameEndingInTvc")} onChange={e => setObject(e.target.value.trim())} /></label>}
        <Button type="submit" className="self-end" disabled={!!reason(readOnly ? "raw.export" : "config.edit") || busy}>{readOnly ? ui("settings.reviewAndImportFromS3") : ui("settings.reviewS3Destination")}</Button>
        <Button type="button" variant="ghost" onClick={() => setShowS3(false)}>{ui("common.cancel")}</Button>
      </form>}
    <p>{ui("settings.toRecoverFromDiskImport")}</p>
    <Button size="sm" variant="outline" title={reason("raw.export")} disabled={!!reason("raw.export") || busy} onClick={() => void run({ action: "file" })}>{ui("settings.openEncryptedCopy")}</Button>
    {location && <details>
      <summary className="cursor-pointer font-medium">{ui("settings.recoverACopy")}</summary>
      <div className="mt-3 space-y-3">
        <p>{ui("settings.importTheOriginalRecoveryKey")}</p>
        {!object && state.capturedAt && <p className="font-medium">{ui("settings.selectedBackupCapturedCapturedAt", { capturedAt: new Date(state.capturedAt).toLocaleString(uiLocale()) })}</p>}
        <label>{ui("settings.recoveryFile")}<input className={field} value={object} placeholder={state.lastObject || ui("settings.fileNameEndingInTvc")} onChange={e => setObject(e.target.value.trim())} /></label>
        <Button variant="outline" title={reason("raw.export")} disabled={!!reason("raw.export") || busy || !(object || state.lastObject)} onClick={() => void run({ action: "recover", name: object || state.lastObject!, backup: object ? "" : state.lastBackup! })}>{ui("settings.reviewAndImportLocally")}</Button>
      </div>
    </details>}
  </div>
}

export function SecondaryCopies({ active }: { active: boolean }) {
  const ui = useUiText()
  const tenants = useTenants().filter(t => t.credentials?.tenantId)
  const [selected, setSelected] = useState("")
  const id = tenants.find(t => t.credentials!.tenantId === selected)?.credentials?.tenantId ?? tenants[0]?.credentials?.tenantId
  if (!id) return null
  return <Card>
    <CardHeader className="p-7 pb-4">
      <CardTitle className="flex items-center gap-3 text-xl font-medium"><CloudUpload className="size-5" />{ui("settings.secondaryCopies")}</CardTitle>
      <CardDescription>{ui("settings.proAndMspCanSend")}</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4 px-7 pb-7">
      <label className="block text-sm">{ui("common.tenant")}<select className={field} value={id} onChange={e => setSelected(e.target.value)}>
        {tenants.map(t => <option key={t.id} value={t.credentials!.tenantId}>{t.name}</option>)}
      </select></label>
      <TenantCopies key={id} id={id} active={active} />
    </CardContent>
  </Card>
}
