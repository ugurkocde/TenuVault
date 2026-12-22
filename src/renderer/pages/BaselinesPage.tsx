import { uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "../components/TenantPrompt"
import { Suspense, lazy, useState } from "react"
import { Link, useNavigate, useParams } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { Layers } from "lucide-react"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { useLicense, useTenantPlan } from "../lib/license"
import { canUse, GatedButton, LockedPreview } from "../components/PlanGate"
import { OIB_CUSTOMISE_ROUTE } from "../components/oib/routes"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { toast } from "../lib/toast"
import { createFromSnapshot, listCustomBaselines, listSnapshots, type Baseline, type SnapshotOption } from "../features/custom-baselines/api"

const BaselineDetail = lazy(() => import("../features/custom-baselines/BaselineDetail"))

const card = "space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
const inputClass = "h-10 w-full rounded-full border border-gray-200 bg-white px-4 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"

const PREVIEW = {
  summary: uiSource("baselines.yourOrganizationsOwnSettingsCatalog"),
  points: [
    uiSource("baselines.immutableVersionsWithAChange"),
    uiSource("baselines.rebaseOntoANewerOib"),
    uiSource("baselines.compareABaselineWithOib"),
  ],
}

/**
 * My baselines: custom baselines of the selected tenant (Pro and MSP). The list is readable on
 * every plan; creating, editing, deploying and comparing need customBaselines.
 */
export default function BaselinesPage() {
  const ui = useUiText()
  const { baselineId } = useParams()
  const { selectedTenant } = useSelectedTenant()
  const tenantId = selectedTenant?.credentials?.tenantId
  const plan = useTenantPlan(tenantId)
  const allowed = canUse(plan, "customBaselines")
  const licenseKnown = useLicense().status !== null
  const navigate = useNavigate()
  const list = useQuery({ queryKey: ["custom-baselines", tenantId], queryFn: () => listCustomBaselines(selectedTenant!), enabled: !!tenantId, retry: false })
  const baselines = (list.data?.baselines ?? []).filter((baseline) => baseline.status !== "archived")
  const archived = (list.data?.baselines ?? []).filter((baseline) => baseline.status === "archived")

  if (!selectedTenant) return <div className="mx-auto max-w-6xl p-6 lg:p-8"><h1 className="mb-6 text-4xl font-medium tracking-tight">{ui("common.myBaselines")}</h1><TenantPrompt description={ui("baselines.createAndCompareBaselinesFor")} /></div>

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6 lg:p-8">
      <div>
        <Link to="/portal/frameworks" className="text-sm text-blue-700 hover:underline dark:text-blue-400">{ui("common.frameworks")}</Link>
        <h1 className="mt-2 flex items-center gap-3 text-4xl font-medium tracking-tight text-gray-900 dark:text-gray-100 text-balance leading-tight"><Layers className="h-8 w-8" aria-hidden="true" />{ui("common.myBaselines")}</h1>
        <p className="mt-2 max-w-3xl text-sm text-gray-600 dark:text-gray-400 text-pretty">{ui("baselines.baselinesOfSelectedTenantName", { selectedTenantName: selectedTenant.name })}</p>
      </div>
      {licenseKnown && !allowed && <LockedPreview feature="customBaselines" summary={ui(PREVIEW.summary)} points={PREVIEW.points.map((point) => ui(point))} />}

      {baselineId ? (
        <Suspense fallback={<div className="h-24 animate-pulse rounded-3xl bg-card" />}>
          <BaselineDetail key={`${baselineId}:${selectedTenant.id}`} tenant={selectedTenant} baselineId={baselineId} allowed={allowed} deployments={(list.data?.deployments ?? []).filter((entry) => entry.baselineId === baselineId)} comparisons={(list.data?.comparisons ?? []).filter((entry) => entry.baselineId === baselineId)} onChanged={() => void list.refetch()} />
        </Suspense>
      ) : (
        <>
          <section aria-label={ui("baselines.createABaseline")} className={card}>
            <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{ui("baselines.createABaseline")}</h2>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-2xl border border-gray-100 p-4 dark:border-gray-800">
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100 text-pretty">{ui("baselines.customizeOpenintunebaseline")}</p>
                <p className="text-sm text-gray-600 dark:text-gray-400 text-pretty">{ui("baselines.chooseAPlatformUnderYour")}</p>
                <Button type="button" variant="outline" onClick={() => navigate(OIB_CUSTOMISE_ROUTE)}>{ui("baselines.openOpenintunebaseline")}</Button>
              </div>
              <SnapshotCreator key={selectedTenant.id} tenant={selectedTenant} allowed={allowed} plan={plan} onCreated={(id) => { void list.refetch(); navigate(`/portal/baselines/${id}`) }} />
            </div>
          </section>

          <section aria-label={ui("common.baselines")} className={card}>
            <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{allowed ? ui("common.baselines") : ui("common.storedBaselinesReadOnly")}</h2>
            {list.isLoading && <div className="h-16 animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-800" />}
            {list.error && <p role="alert" className="text-sm text-red-700 dark:text-red-400 text-pretty">{list.error instanceof Error ? uiKnown(list.error.message) : ui("common.baselinesCouldNotBeLoaded")}</p>}
            {list.data && !baselines.length && <p className="text-sm text-gray-600 dark:text-gray-400 text-pretty">{archived.length ? ui("baselines.noActiveBaseline") : ui("baselines.noBaselineYet")}</p>}
            <BaselineList baselines={baselines} />
            {archived.length > 0 && (
              <details className="pt-2">
                <summary className="cursor-pointer text-sm font-medium text-gray-700 dark:text-gray-300">{ui("baselines.archivedArchivedCount", { archivedCount: archived.length })}</summary>
                <p className="mt-2 text-xs text-gray-500 text-pretty">{ui("baselines.archivedBaselinesAreReadOnly")}</p>
                <BaselineList baselines={archived} />
              </details>
            )}
          </section>
        </>
      )}
    </div>
  )
}

function BaselineList({ baselines }: { baselines: Baseline[] }) {
  const ui = useUiText()
  return (
    <ul className="divide-y divide-gray-100 dark:divide-gray-800">
      {baselines.map((baseline) => (
        <li key={baseline.id}>
          <Link to={`/portal/baselines/${baseline.id}`} className="flex flex-wrap items-center gap-3 rounded-2xl px-2 py-3 hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 dark:hover:bg-gray-900">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">{baseline.name}</span>
              <span className="block text-xs text-gray-500">{uiKnown(baseline.summary)}</span>
            </span>
            <Chip tone="neutral">{baseline.origin === "oib" ? ui("baselines.fromOib") : ui("baselines.fromSnapshot")}</Chip>
            <Chip tone="coral">v{baseline.currentVersion}</Chip>
            {baseline.status !== "archived" && baseline.latestKnownRelease && <Chip tone="warning">{ui("baselines.newerOibVersion")}</Chip>}
          </Link>
        </li>
      ))}
    </ul>
  )
}

function SnapshotCreator({ tenant, allowed, plan, onCreated }: { tenant: NonNullable<ReturnType<typeof useSelectedTenant>["selectedTenant"]>; allowed: boolean; plan: ReturnType<typeof useTenantPlan>; onCreated: (id: string) => void }) {
  const ui = useUiText()
  const [snapshots, setSnapshots] = useState<SnapshotOption[] | null>(null)
  const [backupId, setBackupId] = useState("")
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : ui("common.theRequestFailed"), "error")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2 rounded-2xl border border-gray-100 p-4 dark:border-gray-800">
      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 text-pretty">{ui("baselines.companyBaselineFromABackup")}</p>
      <p className="text-sm text-gray-600 dark:text-gray-400 text-pretty">{ui("baselines.usesTheSettingsCatalogPolicies")}</p>
      {!snapshots ? (
        <GatedButton feature="customBaselines" plan={plan} variant="outline" disabled={busy} onClick={() => void run(async () => setSnapshots((await listSnapshots(tenant)).snapshots))}>{ui("common.chooseABackup")}</GatedButton>
      ) : (
        <div className="space-y-2">
          <label className="block text-xs text-gray-500">{ui("common.backup")}
            <select className={inputClass} value={backupId} onChange={(event) => setBackupId(event.target.value)}>
              <option value="">{ui("baselines.chooseACompleteBackup")}</option>
              {snapshots.map((entry) => <option key={entry.id} value={entry.id} disabled={!entry.usable}>{entry.usable ? entry.id : ui("baselines.backupStatusNotComplete", { backup: entry.id, status: uiKnown(entry.status) })}</option>)}
            </select>
          </label>
          <label className="block text-xs text-gray-500">{ui("common.name")}<input className={inputClass} value={name} maxLength={200} onChange={(event) => setName(event.target.value)} placeholder={ui("baselines.forExampleContosoWorkstationStandard")} /></label>
          <Button type="button" disabled={busy || !backupId || !allowed} onClick={() => void run(async () => {
            const { baseline } = await createFromSnapshot(tenant, backupId, name.trim() || undefined)
            toast(ui("baselines.companyBaselineCreatedAsVersion"), "success")
            onCreated(baseline.id)
          })}>{busy ? ui("common.readingTheBackup") : ui("baselines.createCompanyBaseline")}</Button>
          {!snapshots.length && <p className="text-xs text-gray-500 text-pretty">{ui("baselines.noBackupIsAvailableRun")}</p>}
        </div>
      )}
    </div>
  )
}
