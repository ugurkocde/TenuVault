import { uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useNavigate, useSearchParams } from "react-router-dom"
import { Archive, ArchiveRestore, Trash2 } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { useConfirm } from "~/components/ConfirmDialog"
import { Chip } from "~/components/dashboard/tiles"
import { cn } from "~/lib/utils"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { toast } from "../../lib/toast"
import { archiveBaseline, deleteBaseline, getCustomBaseline, type Comparison, type Deployment } from "./api"
import { VersionEditor } from "./VersionEditor"
import { DeployPanel } from "./DeployPanel"
import { RebasePanel } from "./RebasePanel"
import { ComparePanel } from "./ComparePanel"

const SECTIONS = [["settings", uiSource("common.settings")], ["deploy", uiSource("common.deploy")], ["updates", uiSource("customBaselines.oibUpdates")], ["compare", uiSource("common.compare")], ["history", uiSource("common.history")]] as const
type Section = (typeof SECTIONS)[number][0]

/**
 * One baseline: its versions and settings, deployments, rebases onto newer OIB releases and
 * comparisons. Without the plan every section is read-only and shows stored records only. A
 * baseline that was never deployed can be deleted; a deployed one is archived instead, which
 * keeps its deployments workable but stops editing, deploying and rebasing until restored.
 */
export default function BaselineDetail({ tenant, baselineId, allowed, deployments, comparisons, onChanged }: { tenant: Tenant; baselineId: string; allowed: boolean; deployments: Deployment[]; comparisons: Comparison[]; onChanged: () => void }) {
  const ui = useUiText()
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const { confirm, confirmDialog } = useConfirm()
  const section = SECTIONS.find(([id]) => id === searchParams.get("section"))?.[0] ?? "settings"
  const setSection = (next: Section) => setSearchParams(next === "settings" ? {} : { section: next })
  const [viewing, setViewing] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const detail = useQuery({ queryKey: ["custom-baselines", tenant.credentials?.tenantId, baselineId, viewing], queryFn: () => getCustomBaseline(tenant, baselineId, viewing ?? undefined) })
  const refresh = () => {
    void detail.refetch()
    onChanged()
  }
  if (detail.isLoading) return <div className="h-24 animate-pulse rounded-3xl bg-card" />
  if (detail.error || !detail.data) return <p role="alert" className="rounded-3xl bg-red-50 p-4 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-300 text-pretty">{detail.error instanceof Error ? uiKnown(detail.error.message) : ui("customBaselines.theBaselineCouldNotBeLoaded")}</p>
  const { baseline, version, rebases, settingNames } = detail.data
  const provenance = baseline.provenance
  const reference = provenance.commit ? ui("customBaselines.referenceCommitCommit", { reference: provenance.reference, commit: provenance.commit.slice(0, 7) }) : provenance.reference
  const archived = baseline.status === "archived"
  const deployed = baseline.deployments.length > 0 || deployments.length > 0
  const editable = allowed && !archived
  const deployedVersions = new Set([...baseline.deployments, ...deployments]
    .filter(entry => entry.status === "applied" || entry.status === "partial" || entry.status === "rolled-back")
    .map(entry => entry.version))

  const act = async (action: () => Promise<void>, failure: string) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : failure, "error")
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!(await confirm({ title: ui("customBaselines.deleteThisBaseline"), description: ui("customBaselines.baselineAndItsCountVersions", { count: baseline.versions.length, baseline: baseline.name }), confirmLabel: ui("customBaselines.deleteBaseline"), destructive: true }))) return
    await act(async () => {
      await deleteBaseline(tenant, baseline.id)
      toast(ui("customBaselines.baselineWasDeleted", { baseline: baseline.name }), "success")
      onChanged()
      navigate("/portal/baselines")
    }, ui("customBaselines.theBaselineCouldNotBeDeleted"))
  }
  const archive = async (next: boolean) => {
    if (next && !(await confirm({ title: ui("customBaselines.archiveThisBaseline"), description: ui("customBaselines.baselineWasDeployedSoIt", { baseline: baseline.name }), confirmLabel: ui("customBaselines.archiveBaseline") }))) return
    await act(async () => {
      await archiveBaseline(tenant, baseline.id, next)
      toast(next ? ui("customBaselines.baselineWasArchived", { baseline: baseline.name }) : ui("customBaselines.baselineWasRestored", { baseline: baseline.name }), "success")
      refresh()
    }, next ? ui("customBaselines.theBaselineCouldNotBe") : ui("customBaselines.theBaselineCouldNotBeRestored"))
  }

  return (
    <div className="space-y-6">
      {confirmDialog}
      <section className="space-y-2 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]" aria-label={ui("customBaselines.baseline")}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 flex-1 text-2xl font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{baseline.name}</h2>
          {archived && <Chip tone="warning">{ui("customBaselines.archived")}</Chip>}
          <Chip tone="neutral">{baseline.origin === "oib" ? ui("common.customizedOib") : ui("customBaselines.companyBaselineFromASnapshot")}</Chip>
          <Chip tone="coral">{ui("customBaselines.currentVCurrentVersion", { currentVersion: baseline.currentVersion })}</Chip>
          {allowed && archived && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void archive(false)}><ArchiveRestore className="mr-2 h-4 w-4" aria-hidden="true" />{ui("common.restore")}</Button>}
          {allowed && !archived && deployed && <Button type="button" variant="outline" size="sm" disabled={busy} title={ui("customBaselines.deployedBaselinesAreArchivedNot")} onClick={() => void archive(true)}><Archive className="mr-2 h-4 w-4" aria-hidden="true" />{ui("customBaselines.archive")}</Button>}
          {allowed && !deployed && <Button type="button" variant="outline" size="sm" disabled={busy} className="text-red-700 hover:text-red-800 dark:text-red-400" onClick={() => void remove()}><Trash2 className="mr-2 h-4 w-4" aria-hidden="true" />{ui("common.delete")}</Button>}
        </div>
        {archived && <p role="status" className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 text-pretty">{ui("customBaselines.thisBaselineIsArchivedAnd")}</p>}
        <p className="text-sm text-gray-600 dark:text-gray-400 text-pretty">
          {provenance.collectedAt ? ui("customBaselines.basedOnReferenceTakenTaken", { reference, takenAt: new Date(provenance.collectedAt).toLocaleString(uiLocale()) }) : ui("customBaselines.basedOnReference", { reference })}
          {baseline.latestKnownRelease ? ` ${ui("customBaselines.aNewerOpenintunebaselineVersionIs", { reference: baseline.latestKnownRelease.reference })}` : ""}
        </p>
        {baseline.excluded.length > 0 && (
          <details className="text-xs text-gray-500">
            <summary className="cursor-pointer">{ui("customBaselines.excludedCountSourcePoliciesAre", { excludedCount: baseline.excluded.length })}</summary>
            <ul className="mt-2 space-y-1 pl-4">{baseline.excluded.map((entry) => <li key={entry.name}>{entry.name}: {uiKnown(entry.reason)}</li>)}</ul>
          </details>
        )}
      </section>

      <nav aria-label={ui("customBaselines.baselineSections")} className="flex flex-wrap gap-2">
        {SECTIONS.map(([id, label]) => (
          <button key={id} type="button" aria-current={section === id ? "page" : undefined} onClick={() => setSection(id)} className={cn("rounded-full px-4 py-2 text-sm font-medium transition-colors", section === id ? "bg-primary text-primary-foreground" : "bg-card text-gray-700 hover:bg-secondary dark:text-gray-300")}>{ui(label)}</button>
        ))}
      </nav>

      {section === "settings" && <VersionEditor key={version.version} tenant={tenant} baseline={baseline} version={version} draft={!deployedVersions.has(version.version)} allowed={editable && version.version === baseline.currentVersion} onViewVersion={setViewing} onSaved={() => { setViewing(null); refresh() }} />}
      {section === "deploy" && <DeployPanel tenant={tenant} baseline={baseline} version={version} allowed={allowed} deployments={deployments} onChanged={refresh} />}
      {section === "updates" && <RebasePanel tenant={tenant} baseline={baseline} rebases={rebases} settingNames={settingNames} allowed={editable} suggestedCommit={searchParams.get("release")} onDeploy={() => { setViewing(null); setSection("deploy") }} onChanged={() => { setViewing(null); refresh() }} />}
      {section === "compare" && <ComparePanel tenant={tenant} baseline={baseline} version={version} allowed={editable} comparisons={comparisons} onChanged={refresh} />}
      {section === "history" && (
        <section aria-label={ui("customBaselines.versionHistory")} className="space-y-3 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{ui("customBaselines.versions")}</h3>
          <p className="text-sm text-gray-500 text-pretty">{ui("customBaselines.everySaveCreatesANew")}</p>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {[...baseline.versions].reverse().map((entry) => (
              <li key={entry.version} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <Chip tone={entry.version === baseline.currentVersion ? "coral" : "neutral"}>{deployedVersions.has(entry.version) ? `v${entry.version}` : ui("customBaselines.vVersionDraft", { version: entry.version })}</Chip>
                <span className="min-w-0 flex-1 text-gray-900 dark:text-gray-100">{uiKnown(entry.note)}<span className="block text-xs text-gray-500">{entry.name}. {ui("customBaselines.countPolicies", { count: entry.policies })} {entry.actor ? ui("customBaselines.dateByActor", { date: new Date(entry.createdAt).toLocaleString(uiLocale()), actor: entry.actor }) : `${new Date(entry.createdAt).toLocaleString(uiLocale())}.`} {ui("customBaselines.baseReference", { reference: entry.base.reference })}</span></span>
                <button type="button" className="text-sm text-blue-700 hover:underline dark:text-blue-400" onClick={() => { setViewing(entry.version); setSection("settings") }}>{ui("common.view")}</button>
              </li>
            ))}
          </ul>
          {baseline.deployments.length > 0 && (
            <>
              <h3 className="pt-2 text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{ui("customBaselines.deployments")}</h3>
              <ul className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                {[...baseline.deployments].reverse().map((entry) => <li key={entry.deploymentId}>{ui("customBaselines.vVersionToTenantTarget", { version: entry.version, targetTenantId: entry.targetTenantId, status: uiKnown(entry.status), date: new Date(entry.at).toLocaleString(uiLocale()) })}</li>)}
              </ul>
            </>
          )}
        </section>
      )}
    </div>
  )
}
