import { useEffect, useState } from "react"
import { CalendarClock } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Tile } from "~/components/dashboard/tiles"
import { bridge } from "../../lib/bridge"
import { uiKnown, useUiText } from "../../lib/i18n"
import type { DocumentRule, DocumentSchedule } from "../../../shared/documentation"
import { field, FormatPicker } from "./DocumentReview"
import { ScopePicker } from "./ScopePicker"
import { canUse } from "../../components/PlanGate"
import type { FeatureTabProps } from "../types"

export default function ScheduleTab({ tenant, plan, allowed }: FeatureTabProps) {
  if (!allowed || !canUse(plan, "scheduledDocumentation") || !tenant.credentials) return null
  return <SchedulePanel tenantId={tenant.credentials.tenantId} />
}

export function SchedulePanel({ tenantId }: { tenantId: string }) {
  const ui = useUiText()
  const [schedule, setSchedule] = useState<DocumentSchedule>()
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let current = true
    setSchedule(undefined)
    setEditing(false)
    setBusy(true)
    setError("")
    bridge.documentation.schedule(tenantId).then(value => {
      if (current) setSchedule(value)
    }).catch(() => {
      if (current) setError(ui("documentation.failed"))
    }).finally(() => { if (current) setBusy(false) })
    return () => { current = false }
  }, [tenantId, revision])
  const update = async (rule?: DocumentRule) => {
    setBusy(true)
    setError("")
    try {
      const result = rule ? await bridge.documentation.configure(tenantId, rule) : await bridge.documentation.retry(tenantId)
      setSchedule(result)
      setEditing(false)
    } catch (reason) {
      setError(reason instanceof Error ? uiKnown(reason.message) : ui("documentation.failed"))
    } finally { setBusy(false) }
  }
  const last = schedule?.last
  return <Tile className="@container gap-3 text-sm [&_button]:h-auto [&_button]:min-h-10 [&_button]:max-w-full [&_button]:whitespace-normal" aria-busy={busy}>
    <h2 className="flex items-center gap-2 text-lg font-medium"><CalendarClock className="size-5" />{ui("documentation.after")}</h2>
    <p className="text-gray-600">{ui("documentation.scheduleSummary")}</p>
    {busy && <p role="status">{ui("common.loading")}</p>}
    {error && <p role="alert">{error}</p>}
    {!schedule && !busy && <div className="flex flex-wrap gap-2">
      <Button onClick={() => setRevision(revision + 1)}>{ui("common.retry")}</Button>
      <Button variant="outline" onClick={() => update({ enabled: false, format: "pdf", keep: 12, cadence: "each" })}>
        {ui("documentation.disable")}
      </Button>
    </div>}
    {schedule && <>
      {schedule.enabled && <div role="status" className="break-all rounded-xl bg-gray-50 p-3">
        <p>{schedule.format.toUpperCase()} · {schedule.cadence === "each" ? ui("documentation.each") : schedule.cadence === "weekly" ? ui("settings.weekly") : ui("settings.monthly")} · {ui("documentation.keep")} {schedule.keep}</p>
        <p className="text-gray-600">{schedule.destination}</p>
      </div>}
      {last && <p role="status">{last.at} · {last.outcome === "failed" ? ui("common.failed") : last.outcome === "skipped" ? ui("common.skipped") : ui("tenants.saved")} · {uiKnown(last.message)}</p>}
      {schedule.warnings?.map(warning => <p role="alert" key={warning}>{uiKnown(warning)}</p>)}
      {editing ? <RuleEditor schedule={schedule} busy={busy} onSave={update} cancel={() => setEditing(false)} /> :
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={() => setEditing(true)}>{schedule.enabled ? ui("common.edit") : ui("documentation.setup")}</Button>
          {schedule.enabled && <>
            <Button variant="outline" disabled={busy} onClick={() => update()}>{ui("common.retry")}</Button>
            <Button variant="outline" disabled={busy} onClick={() => update({
              enabled: false, format: schedule.format, folders: schedule.folders, keep: schedule.keep, cadence: schedule.cadence,
            })}>{ui("documentation.disable")}</Button>
          </>}
        </div>}
    </>}
  </Tile>
}

function RuleEditor({ schedule, busy, onSave, cancel }: {
  schedule: DocumentSchedule; busy: boolean; onSave: (rule: DocumentRule) => void; cancel: () => void
}) {
  const ui = useUiText()
  const [format, setFormat] = useState(schedule.format)
  const [folders, setFolders] = useState(schedule.folders)
  const [cadence, setCadence] = useState(schedule.cadence)
  const [keep, setKeep] = useState(schedule.enabled ? String(schedule.keep) : "")
  return <fieldset disabled={busy} className="min-w-0 space-y-4">
    <div className="grid items-end gap-3 @2xl:grid-cols-3 [&_label]:min-w-0">
      <FormatPicker format={format} onChange={setFormat} />
      <label>{ui("settings.frequency")}
        <select className={field} value={cadence} onChange={event => setCadence(event.target.value as DocumentRule["cadence"])}>
          <option value="each">{ui("documentation.each")}</option>
          <option value="weekly">{ui("settings.weekly")}</option>
          <option value="monthly">{ui("settings.monthly")}</option>
        </select>
      </label>
      <label>{ui("documentation.keep")}
        <input type="number" min={0} max={365} required className={field} value={keep} onChange={event => setKeep(event.target.value)} />
      </label>
    </div>
    <ScopePicker folders={folders} onChange={setFolders} />
    <p className="text-gray-600">{ui("documentation.retention")} {ui("documentation.destination")}</p>
    <div className="flex flex-wrap gap-2">
      <Button disabled={!keep || !Number.isSafeInteger(Number(keep)) || Number(keep) < 0 || Number(keep) > 365 || folders?.length === 0}
        onClick={() => onSave({ enabled: true, format, folders, cadence, keep: Number(keep) })}>{ui("documentation.folder")}</Button>
      <Button variant="outline" onClick={cancel}>{ui("common.cancel")}</Button>
    </div>
  </fieldset>
}
