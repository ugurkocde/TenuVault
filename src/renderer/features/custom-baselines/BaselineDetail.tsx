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

const SECTIONS = [["settings", "Settings"], ["deploy", "Deploy"], ["updates", "OIB updates"], ["compare", "Compare"], ["history", "History"]] as const
type Section = (typeof SECTIONS)[number][0]

/**
 * One baseline: its versions and settings, deployments, rebases onto newer OIB releases and
 * comparisons. Without the plan every section is read-only and shows stored records only. A
 * baseline that was never deployed can be deleted; a deployed one is archived instead, which
 * keeps its deployments workable but stops editing, deploying and rebasing until restored.
 */
export default function BaselineDetail({ tenant, baselineId, allowed, deployments, comparisons, onChanged }: { tenant: Tenant; baselineId: string; allowed: boolean; deployments: Deployment[]; comparisons: Comparison[]; onChanged: () => void }) {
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
  if (detail.error || !detail.data) return <p role="alert" className="rounded-3xl bg-red-50 p-4 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-300 text-pretty">{detail.error instanceof Error ? detail.error.message : "The baseline could not be loaded."}</p>
  const { baseline, version, rebases, settingNames } = detail.data
  const provenance = baseline.provenance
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
      toast(error instanceof Error ? error.message : failure, "error")
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!(await confirm({ title: "Delete this baseline?", description: `${baseline.name} and its ${baseline.versions.length} version${baseline.versions.length === 1 ? "" : "s"}, rebases and comparisons are deleted from TenuVault. It was never deployed, so no tenant changes. This cannot be undone.`, confirmLabel: "Delete baseline", destructive: true }))) return
    await act(async () => {
      await deleteBaseline(tenant, baseline.id)
      toast(`${baseline.name} was deleted.`, "success")
      onChanged()
      navigate("/portal/baselines")
    }, "The baseline could not be deleted.")
  }
  const archive = async (next: boolean) => {
    if (next && !(await confirm({ title: "Archive this baseline?", description: `${baseline.name} was deployed, so it is kept with its deployment history. Archived baselines are read-only and listed under Archived in My baselines; their change sets can still be reviewed, applied and rolled back. You can restore it at any time.`, confirmLabel: "Archive baseline" }))) return
    await act(async () => {
      await archiveBaseline(tenant, baseline.id, next)
      toast(next ? `${baseline.name} was archived.` : `${baseline.name} was restored.`, "success")
      refresh()
    }, next ? "The baseline could not be archived." : "The baseline could not be restored.")
  }

  return (
    <div className="space-y-6">
      {confirmDialog}
      <section className="space-y-2 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]" aria-label="Baseline">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 flex-1 text-2xl font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{baseline.name}</h2>
          {archived && <Chip tone="warning">archived</Chip>}
          <Chip tone="neutral">{baseline.origin === "oib" ? "customized OIB" : "company baseline from a snapshot"}</Chip>
          <Chip tone="coral">current v{baseline.currentVersion}</Chip>
          {allowed && archived && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void archive(false)}><ArchiveRestore className="mr-2 h-4 w-4" aria-hidden="true" />Restore</Button>}
          {allowed && !archived && deployed && <Button type="button" variant="outline" size="sm" disabled={busy} title="Deployed baselines are archived, not deleted, so their deployment history stays" onClick={() => void archive(true)}><Archive className="mr-2 h-4 w-4" aria-hidden="true" />Archive</Button>}
          {allowed && !deployed && <Button type="button" variant="outline" size="sm" disabled={busy} className="text-red-700 hover:text-red-800 dark:text-red-400" onClick={() => void remove()}><Trash2 className="mr-2 h-4 w-4" aria-hidden="true" />Delete</Button>}
        </div>
        {archived && <p role="status" className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 text-pretty">This baseline is archived and read-only. Its deployments and change sets still work; restore it to edit, deploy or rebase it.</p>}
        <p className="text-sm text-gray-600 dark:text-gray-400 text-pretty">
          Based on {provenance.reference}{provenance.commit ? ` (commit ${provenance.commit.slice(0, 7)})` : ""}{provenance.collectedAt ? `, taken ${new Date(provenance.collectedAt).toLocaleString()}` : ""}.
          {baseline.latestKnownRelease ? ` A newer OpenIntuneBaseline version is available: ${baseline.latestKnownRelease.reference}.` : ""}
        </p>
        {baseline.excluded.length > 0 && (
          <details className="text-xs text-gray-500">
            <summary className="cursor-pointer">{baseline.excluded.length} source policies are not part of this baseline</summary>
            <ul className="mt-2 space-y-1 pl-4">{baseline.excluded.map((entry) => <li key={entry.name}>{entry.name}: {entry.reason}</li>)}</ul>
          </details>
        )}
      </section>

      <nav aria-label="Baseline sections" className="flex flex-wrap gap-2">
        {SECTIONS.map(([id, label]) => (
          <button key={id} type="button" aria-current={section === id ? "page" : undefined} onClick={() => setSection(id)} className={cn("rounded-full px-4 py-2 text-sm font-medium transition-colors", section === id ? "bg-primary text-primary-foreground" : "bg-card text-gray-700 hover:bg-secondary dark:text-gray-300")}>{label}</button>
        ))}
      </nav>

      {section === "settings" && <VersionEditor key={version.version} tenant={tenant} baseline={baseline} version={version} draft={!deployedVersions.has(version.version)} allowed={editable && version.version === baseline.currentVersion} onViewVersion={setViewing} onSaved={() => { setViewing(null); refresh() }} />}
      {section === "deploy" && <DeployPanel tenant={tenant} baseline={baseline} version={version} allowed={allowed} deployments={deployments} onChanged={refresh} />}
      {section === "updates" && <RebasePanel tenant={tenant} baseline={baseline} rebases={rebases} settingNames={settingNames} allowed={editable} suggestedCommit={searchParams.get("release")} onDeploy={() => { setViewing(null); setSection("deploy") }} onChanged={() => { setViewing(null); refresh() }} />}
      {section === "compare" && <ComparePanel tenant={tenant} baseline={baseline} version={version} allowed={editable} comparisons={comparisons} onChanged={refresh} />}
      {section === "history" && (
        <section aria-label="Version history" className="space-y-3 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">Versions</h3>
          <p className="text-sm text-gray-500 text-pretty">Every save creates a new version. You can save drafts before deploying any version.</p>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {[...baseline.versions].reverse().map((entry) => (
              <li key={entry.version} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <Chip tone={entry.version === baseline.currentVersion ? "coral" : "neutral"}>v{entry.version}{!deployedVersions.has(entry.version) ? " · Draft" : ""}</Chip>
                <span className="min-w-0 flex-1 text-gray-900 dark:text-gray-100">{entry.note}<span className="block text-xs text-gray-500">{entry.name}. {entry.policies} policies. {new Date(entry.createdAt).toLocaleString()}{entry.actor ? ` by ${entry.actor}` : ""}. Base: {entry.base.reference}.</span></span>
                <button type="button" className="text-sm text-blue-700 hover:underline dark:text-blue-400" onClick={() => { setViewing(entry.version); setSection("settings") }}>View</button>
              </li>
            ))}
          </ul>
          {baseline.deployments.length > 0 && (
            <>
              <h3 className="pt-2 text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">Deployments</h3>
              <ul className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                {[...baseline.deployments].reverse().map((entry) => <li key={entry.deploymentId}>v{entry.version} to tenant {entry.targetTenantId}: {entry.status} ({new Date(entry.at).toLocaleString()})</li>)}
              </ul>
            </>
          )}
        </section>
      )}
    </div>
  )
}
