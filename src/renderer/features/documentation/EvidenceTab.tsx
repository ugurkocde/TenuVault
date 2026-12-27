import { useState } from "react"
import { Archive } from "lucide-react"
import { Tile } from "~/components/dashboard/tiles"
import { useTenants } from "~/contexts/TenantContext"
import { frameworks } from "../../../shared/frameworks/catalog"
import { bridge } from "../../lib/bridge"
import { tenantLicense, tenantPlan, useLicense } from "../../lib/license"
import { useUiText } from "../../lib/i18n"
import { canUse } from "../../components/PlanGate"
import type { FeatureTabProps } from "../types"
import { check, DocumentReview, field, toggle } from "./DocumentReview"

const supported = frameworks.filter(item => item.nativeId && !item.disabledReason && !item.id.startsWith("cis-"))

export default function EvidenceTab({ allowed, tenant, plan }: FeatureTabProps) {
  if (!allowed || !canUse(plan, "periodEvidence") || !tenant.credentials) return null
  return <EvidenceForm current={tenant.credentials.tenantId} />
}

function EvidenceForm({ current }: { current: string }) {
  const ui = useUiText()
  const { status } = useLicense()
  const tenants = useTenants()
  const [selection, setSelection] = useState([current.toLowerCase()])
  const [start, setStart] = useState("")
  const [end, setEnd] = useState("")
  const [ids, setIds] = useState(supported.filter(item => ["iso-27001", "soc2"].includes(item.id)).map(item => item.id))
  const [includeActors, setActors] = useState(false)
  const customers = new Map<string, string>()
  for (const tenant of tenants) {
    const id = tenant.credentials?.tenantId.toLowerCase()
    if (!id || !tenant.resources?.storageAccountName) continue
    const license = tenantLicense(status, id)
    if (license?.signedIn && canUse(tenantPlan(license), "periodEvidence")) customers.set(id, tenant.name)
  }
  const selected = selection.filter(id => customers.has(id))
  const requests = selected.map(tenantId => ({ tenantId, start, end, frameworks: ids, includeActors }))
  const datesValid = /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && start <= end && Date.parse(end) - Date.parse(start) < 366 * 86400000
  const valid = selected.length > 0 && selected.length <= 20 && selected.length === selection.length && ids.length > 0 && datesValid
  return <Tile className="@container gap-5 text-sm">
    <div>
      <h2 className="flex items-center gap-2 text-lg font-medium"><Archive className="size-5" />{ui("documentation.evidence")}</h2>
      <p className="mt-1 text-gray-600">{ui("documentation.package")} {ui("documentation.dates")}</p>
    </div>
    <div className="grid max-w-xl gap-3 @lg:grid-cols-2">
      <label className="min-w-0">{ui("documentation.start")}<input type="date" className={field} max={end} value={start} onChange={event => setStart(event.target.value)} /></label>
      <label className="min-w-0">{ui("documentation.end")}<input type="date" className={field} min={start} value={end} onChange={event => setEnd(event.target.value)} /></label>
    </div>
    {start && end && !datesValid && <p role="alert" className="text-red-700">{ui("documentation.dates")}</p>}
    <fieldset className="min-w-0">
      <legend className="mb-2 font-medium">{ui("common.frameworks")}</legend>
      <div className="grid gap-2 @lg:grid-cols-2 @4xl:grid-cols-3">
        {supported.map(item => <label className="flex gap-2" key={item.id}>
          <input type="checkbox" className={check} checked={ids.includes(item.id)} onChange={() => setIds(toggle(ids, item.id))} />
          {item.name}
        </label>)}
      </div>
    </fieldset>
    <fieldset className="min-w-0 rounded-2xl bg-gray-50 p-4">
      <legend className="font-medium">{ui("common.tenants")}</legend>
      <p className="mb-3 text-gray-600">{ui("documentation.separate")}</p>
      {Array.from(customers, ([id, name]) => <label key={id} className="mb-2 flex flex-wrap gap-2">
        <input type="checkbox" className={check} checked={selected.includes(id)} disabled={selected.length >= 20 && !selected.includes(id)} onChange={() => setSelection(toggle(selected, id))} />
        {name} <span className="break-all text-gray-500">{id}</span>
      </label>)}
      {!selection.every(id => customers.has(id)) && <p role="alert">{ui("documentation.missing")}</p>}
    </fieldset>
    <label className="flex items-start gap-2"><input type="checkbox" className={check} checked={includeActors} onChange={event => setActors(event.target.checked)} />{ui("documentation.actors")}</label>
    <DocumentReview key={JSON.stringify([requests, valid])} names={selected.map(id => `${customers.get(id)} · ${id}`)}
      format="zip" disabled={!valid} prepare={async job => requests.length === 1
        ? [await bridge.documentation.evidence(requests[0]!, job)]
        : bridge.documentation.evidenceBatch(requests, job)} />
  </Tile>
}
