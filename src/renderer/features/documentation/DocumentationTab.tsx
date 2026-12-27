import { useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { FileText, GitCompare } from "lucide-react"
import { Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import { backupDate } from "~/lib/backup-job-display"
import type { BackupSummary } from "~/components/backup/types"
import type { DocumentFormat } from "../../../shared/documentation"
import { useBackupList } from "../../lib/backup-list"
import { bridge } from "../../lib/bridge"
import { uiKnown, useUiText } from "../../lib/i18n"
import { canUse } from "../../components/PlanGate"
import type { FeatureTabProps } from "../types"
import { documentSource } from "./document-source"
import { ScopePicker } from "./ScopePicker"
import { DocumentReview, field, FormatPicker } from "./DocumentReview"

export default function DocumentationTab(props: FeatureTabProps) {
  return <DocumentForm {...props} compare={false} />
}

export function CompareTab(props: FeatureTabProps) {
  if (!props.allowed || !canUse(props.plan, "documentationComparison")) return null
  return <DocumentForm {...props} compare />
}

function DocumentForm({ tenant, allowed, compare }: FeatureTabProps & { compare: boolean }) {
  const ui = useUiText()
  const [params, setParams] = useSearchParams()
  const tenantId = tenant.credentials?.tenantId
  const list = useBackupList(allowed ? tenant : null)
  const linkedTenant = params.get("tenant") ?? params.get("sourceTenant")
  const source = linkedTenant?.toLowerCase() === tenantId?.toLowerCase() ? params.get("backup") ?? "" : ""
  const [baseline, setBaseline] = useState("")
  const [folders, setFolders] = useState<string[]>()
  const [format, setFormat] = useState<DocumentFormat>("pdf")
  if (!allowed || !tenantId) return <Tile><Link className="underline" to="/portal/tenants">{ui("common.signInRequired")}</Link></Tile>
  const backups = list.backups?.filter(documentSource) ?? []
  const backup = backups.find(item => item.id === source)
  const earlier = backup ? backups.filter(item => Date.parse(item.timestamp) < Date.parse(backup.timestamp)) : []
  const compareTo = compare && baseline ? baseline : undefined
  const valid = !!backup && (!compare || earlier.some(item => item.id === compareTo))
  const choose = (id: string) => {
    setBaseline("")
    setParams(id ? { backup: id, sourceTenant: tenantId.toLowerCase() } : {}, { replace: true })
  }
  const request = { tenantId, backupId: source, folders, compareTo }
  const options = (choices: BackupSummary[]) => choices.map(item =>
    <option key={item.id} value={item.id}>{backupDate(item.timestamp)} · {item.id}</option>)
  return (
    <Tile className="gap-5 text-sm">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-medium">
          {compare ? <GitCompare className="size-5" /> : <FileText className="size-5" />}
          {compare ? ui("documentation.compareTitle") : ui("documentation.title")}
        </h2>
        <p className="mt-1 text-gray-600">{compare ? ui("documentation.compareSummary") : ui("documentation.privacy")}</p>
      </div>
      {list.error && <div role="alert">{uiKnown(list.error)} <Button variant="outline" onClick={() => void list.refresh({ force: true })}>{ui("common.retry")}</Button></div>}
      {list.backups === null && list.loading ? <p role="status">{ui("common.loading")}</p> : !backups.length ? <div className="space-y-3">
        <p>{ui("documentation.empty")}</p>
        <Button asChild><Link to="/portal/backup">{ui("documentation.create")}</Link></Button>
      </div> : <>
        <div className={compare ? "grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_10rem]" : "grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_10rem]"}>
          <label className="min-w-0">{compare ? ui("documentation.newer") : ui("common.backup")}
            <select className={field} value={backup ? source : ""} onChange={event => choose(event.target.value)}>
              <option value="">{ui("common.chooseABackup")}</option>
              {options(backups)}
            </select>
          </label>
          {compare && <label className="min-w-0">{ui("documentation.compare")}
            <select className={field} disabled={!earlier.length} value={compareTo ?? ""} onChange={event => setBaseline(event.target.value)}>
              <option value="">{ui("common.chooseABackup")}</option>
              {options(earlier)}
            </select>
          </label>}
          <FormatPicker format={format} onChange={setFormat} />
        </div>
        {((source && !backup) || (compareTo && !valid)) && <p role="alert">{ui("documentation.missing")}</p>}
        {compare && backup && !earlier.length && <p role="status">{ui("documentation.noEarlier")}</p>}
        {compareTo && valid && <p className="text-gray-600">{ui("documentation.twoPoints")}</p>}
        <ScopePicker folders={folders} onChange={setFolders} backup={backup} />
        <DocumentReview key={JSON.stringify([request, valid, format])} names={[tenant.name]} format={format}
          disabled={!valid || folders?.length === 0} prepare={async job => [await bridge.documentation.preview(request, job)]} />
      </>}
    </Tile>
  )
}
