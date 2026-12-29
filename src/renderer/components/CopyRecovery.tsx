import { uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { Button } from "~/components/ui/button"
import type { CopyAction, CopyStatus, RecoveryIndex, S3Location } from "../../shared/managed-backup"

export const field = "block w-full rounded-lg border bg-background px-3 py-2 text-sm"
const labels = { bucket: uiSource("settings.bucket"), region: uiSource("common.region"), owner: uiSource("settings.awsAccountId"), prefix: uiSource("settings.objectPrefix"), kmsKey: uiSource("settings.kmsKeyArnOptional") }

export function newS3(id: string): S3Location {
  return { kind: "s3", region: "", bucket: "", owner: "", prefix: "tenuvault/" + id, format: "json" }
}

export function S3Fields({ value, onChange, enroll }: { value: S3Location; onChange?: (s3: S3Location) => void; enroll?: boolean }) {
  const ui = useUiText()
  return <div className="grid gap-3 md:grid-cols-2">
    <p className="md:col-span-2">{ui("settings.usesTheAwsSdkCredentials")} {enroll ? ui("settings.grantReadAndWriteAccess") : ui("settings.useTheDestinationAndTvc")} {ui("settings.neverEnterAccessKeysHere")}</p>
    {(Object.keys(labels) as Array<keyof typeof labels>).filter(key => enroll || key !== "kmsKey").map(key => <label key={key} className="space-y-1">
      <span>{ui(labels[key])}</span>
      <input className={field} required={key !== "kmsKey"} readOnly={!onChange} value={value[key] ?? ""} onChange={event => onChange?.({ ...value, [key]: event.target.value.trim() })} />
    </label>)}
  </div>
}

type Source = "current" | "s3" | "index" | "disk"
type Run = (action: CopyAction) => Promise<CopyStatus | undefined>

export function CopyRecovery({ id, state, busy, run }: { id: string; state: CopyStatus; busy: boolean; run: Run }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  const [source, setSource] = useState<Source>(state.location ? "current" : "s3")
  const [history, setHistory] = useState<RecoveryIndex>()
  const [index, setIndex] = useState<RecoveryIndex>()
  const [alternate, setAlternate] = useState(() => newS3(id))
  const [name, setName] = useState("")
  const [verified, setVerified] = useState<CopyStatus["verifiedCopy"]>()
  const location = source === "current" ? state.location : source === "index" ? index?.destination : source === "s3" ? alternate : undefined
  const entries = (source === "current" ? history : source === "index" ? index : undefined)?.entries ?? []
  const selected = entries.find(entry => entry.catalog === name)
  const backup = selected?.backupId ?? (source === "current" && name === state.lastObject ? state.lastBackup : "") ?? ""
  const capturedAt = selected?.capturedAt ?? (backup ? state.capturedAt : undefined)
  const choose = (next: Source, imported = index) => {
    setVerified(undefined)
    setSource(next)
    setName(next === "current" ? state.lastObject ?? "" : next === "index" ? imported?.entries[0]?.catalog ?? "" : "")
  }
  const toggle = async () => {
    setOpen(!open)
    if (open) return
    choose(state.location ? "current" : "s3")
    if (state.lastObject) setHistory((await run({ action: "history" }))?.history)
  }
  const loadIndex = async () => {
    const imported = (await run({ action: "openIndex" }))?.history
    if (!imported) return
    setIndex(imported)
    choose("index", imported)
  }
  const recover = async (verifyOnly: boolean) => {
    setVerified(undefined)
    const result = await run(source === "disk" ? { action: "file", verifyOnly }
      : source === "index" && location?.kind === "folder" ? { action: "file", name, backup, verifyOnly }
      : { action: "recover", name, backup, verifyOnly, ...(source !== "current" && location?.kind === "s3" && {
        source: { ...location, format: name.endsWith(".json") ? "json" : "encrypted" },
      }) })
    setVerified(result?.verifiedCopy)
  }
  return <div className="space-y-3">
    <Button size="sm" variant="outline" aria-expanded={open} disabled={busy} onClick={() => void toggle()}>{ui("settings.recoverBackup")}</Button>
    {open && <form className="rounded-xl border p-4" onSubmit={event => { event.preventDefault(); void recover(true) }}>
      <fieldset disabled={busy} className="space-y-3" onChange={() => setVerified(undefined)}>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grow">{ui("common.source")}
            <select className={field} value={source} onChange={event => choose(event.target.value as Source)}>
              {state.location && <option value="current">{ui("settings.currentDestination")}</option>}
              {index && <option value="index">{ui("settings.importedIndex")}</option>}
              <option value="s3">{state.location?.kind === "s3" ? ui("settings.anotherS3") : ui("settings.amazonS3")}</option>
              <option value="disk">{ui("settings.fromDisk")}</option>
            </select>
          </label>
          <Button type="button" variant="outline" onClick={() => void loadIndex()}>{ui("settings.importIndex")}</Button>
        </div>
        <p className="text-muted-foreground">{ui("settings.indexHelp")}</p>
        {location?.kind === "s3" && <S3Fields value={location} onChange={source === "s3" ? setAlternate : undefined} />}
        {location?.kind === "folder" && <p className="break-all">{location.root}</p>}
        {source === "index" && location?.kind === "folder" && <p>{ui("settings.folderIndexHelp")}</p>}
        {!!entries.length && <label className="block">{ui("common.backup")}
          <select className={field} value={selected?.catalog ?? ""} onChange={event => setName(event.target.value)}>
            {!selected && <option value="">{ui("common.chooseABackup")}</option>}
            {entries.map(entry => <option key={entry.catalog} value={entry.catalog}>{new Date(entry.capturedAt).toLocaleString(uiLocale())} · {entry.backupId}</option>)}
          </select>
        </label>}
        {capturedAt && <p className="font-medium">{ui("settings.selectedBackupCapturedCapturedAt", { capturedAt: new Date(capturedAt).toLocaleString(uiLocale()) })}</p>}
        {source === "disk" ? <p>{ui("settings.diskHelp")}</p> : <>
          <label className="block">{ui("settings.recoveryFile")}
            <input required className={field} readOnly={source === "index"} value={name} placeholder={ui("settings.fileNameEndingInTvc")} onChange={event => setName(event.target.value.trim())} />
          </label>
          <p>{name.endsWith(".json") ? ui("settings.jsonTrust") : ui("settings.importTheOriginalRecoveryKey")}</p>
        </>}
        <p className="text-muted-foreground">{ui("settings.verifyHint")}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={source !== "disk" && !name}>{ui("settings.verifyRecoverability")}</Button>
          <Button type="button" disabled={source !== "disk" && !name} variant="outline" onClick={event => {
            if (event.currentTarget.form?.reportValidity()) void recover(false)
          }}>{ui("settings.reviewAndImportLocally")}</Button>
        </div>
        {verified && <p role="status">{ui("settings.verificationSuccess", { backup: verified.backupId, snapshots: verified.count })}</p>}
      </fieldset>
    </form>}
  </div>
}
