import { useLayoutEffect, useRef, useState } from "react"
import { Download, Loader2, ShieldCheck } from "lucide-react"
import { Button } from "~/components/ui/button"
import { bridge } from "../../lib/bridge"
import { uiKnown, useUiText } from "../../lib/i18n"
import type { DocumentFormat, DocumentPreview } from "../../../shared/documentation"

export const field = "mt-1 block h-10 w-full min-w-0 rounded-xl border border-input bg-background px-3 text-sm text-foreground"
export const check = "mt-0.5 size-4 shrink-0 accent-primary"
export const toggle = (values: string[], id: string) => values.includes(id) ? values.filter(value => value !== id) : [...values, id]

export function FormatPicker({ format, onChange }: { format: DocumentFormat; onChange: (format: DocumentFormat) => void }) {
  const ui = useUiText()
  return <label>{ui("notifications.format")}
    <select className={field} value={format} onChange={event => onChange(event.target.value as DocumentFormat)}>
      <option value="pdf">{ui("common.pdf")}</option>
      <option value="docx">{ui("documentation.word")}</option>
    </select>
  </label>
}

const release = (id: string) => { void bridge.documentation.cancel(id).catch(() => undefined) }

type ReviewProps = {
  names: string[]
  format: DocumentFormat | "zip"
  disabled: boolean
  prepare: (job: string) => Promise<DocumentPreview[]>
}

/** The parent keys this boundary by all source inputs. A late reply can only release its handles. */
export function DocumentReview({ names, format, disabled, prepare }: ReviewProps) {
  const ui = useUiText()
  const pending = useRef<string | null>(null)
  const handles = useRef(new Set<string>())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [results, setResults] = useState<DocumentPreview[]>([])
  const heading = useRef<HTMLHeadingElement>(null)
  const clear = () => {
    if (pending.current) release(pending.current)
    pending.current = null
    handles.current.forEach(release)
    handles.current.clear()
  }
  useLayoutEffect(() => clear, [])
  useLayoutEffect(() => { if (results.length) heading.current?.focus() }, [results])
  const reset = () => {
    clear()
    setBusy(false)
    setResults([])
    setError("")
  }
  const run = async () => {
    reset()
    const job = crypto.randomUUID()
    pending.current = job
    setBusy(true)
    try {
      const previews = await prepare(job)
      if (pending.current !== job || previews.length !== names.length) {
        previews.forEach(result => release(result.handle))
        if (pending.current === job) setError(ui("documentation.failed"))
        return
      }
      previews.forEach(result => handles.current.add(result.handle))
      setResults(previews)
    } catch (reason) {
      if (pending.current === job) setError(reason instanceof Error ? uiKnown(reason.message) : ui("documentation.failed"))
    } finally {
      if (pending.current === job) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  return <div className="space-y-4 border-t pt-4">
    <div className="flex flex-wrap items-center gap-3">
      {!busy && <Button disabled={disabled} onClick={run}>{ui("notifications.preview")}</Button>}
      {(!!results.length || busy) && <Button variant="outline" onClick={reset}>{busy ? ui("common.cancel") : ui("common.close")}</Button>}
      {busy && <span role="status" className="flex items-center gap-2"><Loader2 className="size-4 animate-spin" />{ui("documentation.reading")}</span>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </div>
    {!!results.length && <>
      <h3 ref={heading} tabIndex={-1} className="flex items-center gap-2 text-lg font-medium"><ShieldCheck className="size-5" />{ui("common.coverage")}</h3>
      <p className="text-gray-600">{ui("documentation.destination")}</p>
      {results.map((preview, index) => <SavePreview key={preview.handle} preview={preview} name={names[index]!} format={format}
        onConsumed={() => handles.current.delete(preview.handle)} />)}
    </>}
  </div>
}

function SavePreview({ preview, name, format, onConsumed }: {
  preview: DocumentPreview; name: string; format: ReviewProps["format"]; onConsumed: () => void
}) {
  const ui = useUiText()
  const [acknowledged, setAcknowledged] = useState(false)
  const [saving, setSaving] = useState(false)
  const [outcome, setOutcome] = useState("")
  const [failed, setFailed] = useState(false)
  const [hasDigest, setHasDigest] = useState(false)
  const confirm = format === "zip" || preview.partial || !!preview.warnings.length || preview.sections.some(section => section.warnings.length > 0 || section.status !== "complete")
  const save = async () => {
    setSaving(true)
    try {
      const result = await bridge.documentation.save(preview.handle, format, acknowledged)
      setHasDigest(!!result.digest)
      setOutcome(result.saved ? [ui("tenants.saved"), result.digest && `${format === "zip" ? ui("documentation.manifest") : "SHA-256"} · ${result.digest}`].filter(Boolean).join(" · ") : ui("documentation.repeat"))
    } catch (reason) {
      setFailed(true)
      setOutcome(reason instanceof Error ? uiKnown(reason.message) : ui("documentation.failed"))
    } finally {
      setSaving(false)
      onConsumed()
    }
  }
  return <section className="space-y-3 rounded-2xl border p-4">
    <div>
      <h4 className="break-all font-medium">{name}</h4>
      <p className="break-all text-gray-600">{preview.capturedAt} · {preview.backupId}</p>
    </div>
    {preview.partial && <strong className="text-amber-800">{ui("common.partial")}</strong>}
    {preview.warnings.map((warning, index) => <p key={index} className="text-amber-800">{uiKnown(warning)}</p>)}
    <ul className="max-h-80 divide-y overflow-auto rounded-xl bg-gray-50 px-3" tabIndex={0} aria-label={ui("common.coverage")}>
      {preview.sections.map(section => <li key={section.folder} className="py-2">
        <div className="flex flex-wrap justify-between gap-2">
          <span>{uiKnown(section.label)}</span>
          <span className="tabular-nums">{section.status === "complete" ? ui("restoreApprovals.complete") : section.status === "partial" ? ui("common.partial") : section.status === "excluded" ? ui("common.excluded") : ui("common.unavailable")} · {section.count}</span>
        </div>
        {section.observations?.first && section.observations.latest && <p className="break-all text-gray-600">
          {section.observations.first} – {section.observations.latest} · {ui("documentation.age", { hours: String(section.observations.ageHours) })}
        </p>}
        {section.warnings.map((warning, index) => <p key={index} className="text-amber-800">{uiKnown(warning)}</p>)}
      </li>)}
    </ul>
    {outcome ? <div role={failed ? "alert" : "status"} className="break-all">
      <p>{outcome}</p>
      {format === "zip" && hasDigest && <p>{ui("documentation.keepDigest")}</p>}
    </div> : <>
      {confirm && <label className="flex items-start gap-2">
        <input type="checkbox" className={check} disabled={saving} checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
        {ui("documentation.confirm", { tenant: name })}
      </label>}
      <Button disabled={saving || (confirm && !acknowledged)} onClick={save}>
        {saving ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
        {ui("common.save")} {format.toUpperCase()}
      </Button>
    </>}
  </section>
}
