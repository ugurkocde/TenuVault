import { useEffect, useState } from "react"
import { CloudUpload } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { unfinishedCopies, type CopyAction, type CopyStatus, type S3Location } from "../../shared/managed-backup"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

const field = "w-full rounded-lg border bg-background px-3 py-2 text-sm"
const labels = { bucket: "Bucket", region: "Region", owner: "AWS account ID", prefix: "Object prefix", kmsKey: "KMS key ARN (optional)" }

function TenantCopies({ id, active }: { id: string; active: boolean }) {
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
  if (error || !state) return <p role="status">{error || "Checking destination…"}</p>
  const location = state.location
  const unfinished = unfinishedCopies(state)
  return <div className="space-y-4 text-sm">
    {location && <div className="space-y-2 rounded-xl bg-muted p-4">
      <p className="break-all font-medium">{location.kind === "folder" ? location.root : "s3://" + location.bucket + "/" + location.prefix}</p>
      <p role="status">{state.lastVerified ? "Newest backup · " + state.lastBackup + " · Verified " + new Date(state.lastVerified).toLocaleString() : "No verified copies yet"} · {state.pending} pending</p>
      {!!state.needsAttention && <p role="alert"><strong>Copies are failing, retention is paused.</strong> Copies needing attention after 24 attempts · {state.needsAttention}. Check primary storage access, then retry or discard the unfinished copies.</p>}
      {!!state.failed && <p role="alert">Check primary and destination access. Transfers will retry automatically.</p>}
      {state.lastObject && <p>Save the recovery index before changing destinations or stopping copies. You can only export it for the current destination.</p>}
      {state.problem && <p role="alert">{state.problem}</p>}
      <div className="flex flex-wrap gap-2">
        {state.lastObject && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ action: "index" })}>Save recovery index…</Button>}
        <Button size="sm" variant="outline" disabled={busy || !unfinished} onClick={() => void run({ action: "retry" })}>Retry now</Button>
        <Button size="sm" variant="outline" disabled={busy || !!unfinished} onClick={() => setEdit(!edit)}>{edit ? "Cancel" : "Change destination"}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run({ action: unfinished ? "abandon" : "disable" })}>{unfinished ? "Discard pending and stop…" : "Stop copies"}</Button>
      </div>
    </div>}
    {(!location || edit) && <>
      <p>Save your recovery key first. Keep it separate from the destination. Copies stay there until you remove them.</p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} size="sm" variant="outline" onClick={() => void run({ action: "folder" })}>Choose folder or network share</Button>
        <Button disabled={busy} size="sm" variant="outline" aria-expanded={showS3} onClick={() => { setShowS3(!showS3 || readOnly); setReadOnly(false) }}>Amazon S3</Button>
      </div>
    </>}
    <Button size="sm" variant="outline" disabled={busy} onClick={() => { setShowS3(true); setReadOnly(true) }}>Recover from Amazon S3…</Button>
      {showS3 && (readOnly || !location || edit) && <form className="grid gap-3 md:grid-cols-2" onSubmit={event => { event.preventDefault(); void run(readOnly ? { action: "recover", name: object, backup: "", source: s3 } : { action: "s3", location: s3 }) }}>
        <p className="md:col-span-2">Uses the AWS SDK credentials of this OS account. {readOnly ? "Use the destination and .tvc catalog name from your saved recovery index. Read-only recovery does not write a check file." : "Grant read and write access to this prefix."} Never enter access keys here.</p>
        {(Object.keys(labels) as Array<keyof typeof labels>).filter(key => !readOnly || key !== "kmsKey").map(key => <label key={key} className="space-y-1">
          <span>{labels[key]}</span>
          <input className={field} required={key !== "kmsKey"} value={s3[key]} onChange={event => setS3({ ...s3, [key]: event.target.value.trim() })} />
        </label>)}
        {readOnly && <label>Recovery file<input required className={field} value={object} placeholder="File name ending in .tvc" onChange={e => setObject(e.target.value.trim())} /></label>}
        <Button type="submit" className="self-end" disabled={busy}>{readOnly ? "Review and import from S3" : "Review S3 destination"}</Button>
        <Button type="button" variant="ghost" onClick={() => setShowS3(false)}>Cancel</Button>
      </form>}
    <p>To recover from disk, import the original recovery key and keep all .part files beside the .tvc file.</p>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ action: "file" })}>Open encrypted copy…</Button>
    {location && <details>
      <summary className="cursor-pointer font-medium">Recover a copy</summary>
      <div className="mt-3 space-y-3">
        <p>Import the original recovery key on this device. Choose the latest copy or enter another .tvc file name from this destination. Keep any .part files alongside it.</p>
        {!object && state.capturedAt && <p className="font-medium">Selected backup captured {new Date(state.capturedAt).toLocaleString()}</p>}
        <label>Recovery file<input className={field} value={object} placeholder={state.lastObject || "File name ending in .tvc"} onChange={e => setObject(e.target.value.trim())} /></label>
        <Button variant="outline" disabled={busy || !(object || state.lastObject)} onClick={() => void run({ action: "recover", name: object || state.lastObject!, backup: object ? "" : state.lastBackup! })}>Review and import locally</Button>
      </div>
    </details>}
  </div>
}

export function SecondaryCopies({ active }: { active: boolean }) {
  const tenants = useTenants().filter(t => t.credentials?.tenantId)
  const [selected, setSelected] = useState("")
  const id = tenants.find(t => t.credentials!.tenantId === selected)?.credentials?.tenantId ?? tenants[0]?.credentials?.tenantId
  if (!id) return null
  return <Card>
    <CardHeader className="p-7 pb-4">
      <CardTitle className="flex items-center gap-3 text-xl font-medium"><CloudUpload className="size-5" />Secondary copies</CardTitle>
      <CardDescription>Pro and MSP can send an encrypted copy after each successful desktop backup. Runs with warnings, retries and Azure Automation runs are excluded.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4 px-7 pb-7">
      <label className="block text-sm">Tenant<select className={field} value={id} onChange={e => setSelected(e.target.value)}>
        {tenants.map(t => <option key={t.id} value={t.credentials!.tenantId}>{t.name}</option>)}
      </select></label>
      <TenantCopies key={id} id={id} active={active} />
    </CardContent>
  </Card>
}
