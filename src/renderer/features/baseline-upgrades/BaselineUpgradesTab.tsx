import { uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { CIS_FRAMEWORKS } from "../../../shared/plans"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { toast } from "../../lib/toast"
import type { FeatureTabProps } from "../types"
import { baselineSources, checkReleases, compareRelease, getUpgrade, listBaselines, recordInstall, type ReleaseOption } from "./api"
import { UpgradeDetail } from "./UpgradeDetail"

const card = "space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"

/**
 * Baseline upgrades that keep customizations (#144). Record which OIB commit an OpenIntuneBaseline
 * deployment installed, compare it three ways with the latest OpenIntuneBaseline main commit, resolve conflicts, and apply through a
 * reviewed change set. Without the plan it lists stored records read-only.
 */
export default function BaselineUpgradesTab({ tenant, allowed }: FeatureTabProps) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  const [selected, setSelected] = useState<string | null>(null)
  const [releases, setReleases] = useState<Record<string, ReleaseOption[]>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const list = useQuery({ queryKey: ["baseline-upgrades", tenantId], queryFn: () => listBaselines(tenant), enabled: !!tenantId })
  const sources = useQuery({ queryKey: ["baseline-upgrades", tenantId, "sources"], queryFn: () => baselineSources(tenant), enabled: !!tenantId && allowed })
  const detail = useQuery({ queryKey: ["baseline-upgrades", tenantId, selected], queryFn: () => getUpgrade(tenant, selected!), enabled: !!selected })
  const installs = list.data?.installs ?? []
  const upgrades = list.data?.upgrades ?? []
  if (!allowed && !installs.length && !upgrades.length) return null

  const refresh = () => {
    void list.refetch()
    void sources.refetch()
    if (selected) void detail.refetch()
  }
  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label)
    try {
      await action()
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : ui("common.theRequestFailed"), "error")
    } finally {
      setBusy(null)
      refresh()
    }
  }
  const unrecorded = (sources.data?.runs ?? []).filter((run) => !run.recorded)

  return (
    <div className="space-y-6">
      {allowed && unrecorded.length > 0 && (
        <section aria-label={ui("baselineUpgrades.openintunebaselineDeployments")} className={card}>
          <div>
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{ui("baselineUpgrades.recordAnInstalledBaseline")}</h3>
            <p className="max-w-3xl text-sm text-gray-500">{ui("baselineUpgrades.openintunebaselineDeploymentsOnThisDevice")}</p>
          </div>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {unrecorded.map((entry) => (
              <li key={entry.runId} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="min-w-0 flex-1 text-gray-900 dark:text-gray-100">{entry.reference}<span className="block text-xs text-gray-500">{ui("baselineUpgrades.createdAtPoliciesPoliciesCreated", { createdAt: new Date(entry.createdAt).toLocaleString(uiLocale()), policies: entry.policies })}</span></span>
                <Button type="button" variant="outline" disabled={!!busy} onClick={() => void run(`record-${entry.runId}`, async () => {
                  const result = await recordInstall(tenant, entry.runId)
                  toast(result.install.status === "tracked" ? ui("baselineUpgrades.installedBaselineRecorded") : ui("baselineUpgrades.recordedWithUnknownProvenanceUpgrades"), result.install.status === "tracked" ? "success" : "info")
                })}>{ui("baselineUpgrades.record")}</Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label={ui("baselineUpgrades.installedBaselines")} className={card}>
        <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{allowed ? ui("baselineUpgrades.installedBaselines") : ui("common.storedBaselinesReadOnly")}</h3>
        {list.isLoading && <div className="h-16 animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-800" />}
        {list.error && <p className="text-sm text-red-700 dark:text-red-400">{list.error instanceof Error ? uiKnown(list.error.message) : ui("common.baselinesCouldNotBeLoaded")}</p>}
        {list.data && !installs.length && <p className="text-sm text-gray-600">{ui("baselineUpgrades.noInstalledBaselineIsRecorded")}</p>}
        <ul className="space-y-3">
          {installs.map((install) => (
            <li key={install.id} className="rounded-2xl border border-gray-100 p-3 text-sm dark:border-gray-800">
              <div className="flex flex-wrap items-center gap-2">
                <Chip tone={install.status === "tracked" ? "success" : install.status === "mixed" ? "warning" : "neutral"}>{install.status === "unknown-provenance" ? ui("baselineUpgrades.sourceUnknown") : uiKnown(install.status)}</Chip>
                <span className="min-w-0 flex-1 text-gray-900 dark:text-gray-100">{install.reference}</span>
                <span className="text-xs text-gray-500">{ui("baselineUpgrades.customizationVersionCustomizationVersion", { customizationVersion: install.customizationVersion })}</span>
              </div>
              <p className="mt-1 text-xs text-gray-500">{uiKnown(install.summary)}{install.latestKnownRelease ? ` ${ui("baselineUpgrades.newerOpenintunebaselineVersionKnownReference", { reference: install.latestKnownRelease.reference })}` : ""}</p>
              {allowed && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => void run(`releases-${install.id}`, async () => {
                    const result = await checkReleases(tenant, install.id)
                    setReleases({ ...releases, [install.id]: result.releases })
                    toast(result.releases.length ? ui("baselineUpgrades.aNewerOpenintunebaselineVersionIs", { tag: result.releases[0]!.tag }) : uiKnown(result.warning) ?? ui("baselineUpgrades.thisBaselineIsBasedOn"), result.releases.length ? "success" : "info")
                  })}>{ui("baselineUpgrades.checkTheLatestOpenintunebaselineVersion")}</Button>
                  {(releases[install.id] ?? []).map((release) => (
                    <Button key={release.commit} type="button" size="sm" disabled={!!busy} onClick={() => void run(`compare-${release.commit}`, async () => {
                      const result = await compareRelease(tenant, install.id, release.commit)
                      setSelected(result.upgrade.id)
                    })}>{ui("baselineUpgrades.compareWithTag", { tag: release.tag })}</Button>
                  ))}
                  {install.origin.type === "workspace" && !CIS_FRAMEWORKS.has(install.origin.frameworkId) && <Button type="button" size="sm" disabled={!!busy} onClick={() => void run("compare-workspace", async () => { setSelected((await compareRelease(tenant, install.id, null)).upgrade.id) })}>{ui("baselineUpgrades.compareWithTheWorkspacePack")}</Button>}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      {upgrades.length > 0 && (
        <section aria-label={ui("baselineUpgrades.upgrades")} className={card}>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{ui("baselineUpgrades.upgrades")}</h3>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {upgrades.map((upgrade) => (
              <li key={upgrade.id}>
                <button type="button" aria-pressed={selected === upgrade.id} onClick={() => setSelected(selected === upgrade.id ? null : upgrade.id)} className="flex w-full flex-wrap items-center gap-3 rounded-2xl px-2 py-3 text-left hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 dark:hover:bg-gray-900">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">{uiKnown(upgrade.title)}</span>
                    <span className="block text-xs text-gray-500">{uiKnown(upgrade.summary)}</span>
                  </span>
                  <Chip tone={upgrade.status === "applied" ? "success" : upgrade.status === "review" ? "warning" : "coral"}>{uiKnown(upgrade.status)}</Chip>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {detail.data && (
        <section aria-label={ui("baselineUpgrades.upgrade")} className={card}>
          <UpgradeDetail key={detail.data.upgrade.id} tenant={tenant} upgrade={detail.data.upgrade} comparison={detail.data.comparison} changeSets={detail.data.changeSets} settingNames={detail.data.settingNames} allowed={allowed} onChanged={refresh} />
        </section>
      )}
    </div>
  )
}
