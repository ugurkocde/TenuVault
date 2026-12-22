import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Chip } from "~/components/dashboard/tiles"
import { canUse, GatedButton } from "../../components/PlanGate"
import { toast } from "../../lib/toast"
import type { FeatureTabProps } from "../types"
import { usePortfolioTargets } from "../health-review/portfolio-targets"
import { listAdoptions, listStandards, portfolioAdoptions, type AdoptionState } from "./api"
import { AdoptionPanel } from "./AdoptionPanel"
import { CustomizationsPanel } from "./CustomizationsPanel"
import { StandardsLibrary } from "./StandardsLibrary"
import { GovernanceExportButtons } from "../shared/GovernanceExportButtons"
import { standardsCsv, standardsJson } from "../shared/governance-export"
import { deviationLabel, standardsViewState } from "./state"
import { Button } from "~/components/ui/button"

const card = "space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"

const freshness = (state: AdoptionState) => deviationLabel(state).text

/**
 * Standards and customizations (#148), shown as two hub tabs since the Governance
 * split: `customizations` (Pro, the organization's documented deviations) and
 * `standards` (MSP golden standards with adoptions and portfolio). Without a plan
 * each shows stored records read-only. `allowed` follows the tab's own feature.
 */
export default function StandardsTab({ tenant, plan, allowed, section = "standards" }: FeatureTabProps & { section?: "customizations" | "standards" }) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  const msp = canUse(plan, "goldenStandards")
  const [selected, setSelected] = useState<string | null>(null)
  const [portfolio, setPortfolio] = useState<Awaited<ReturnType<typeof portfolioAdoptions>> | null>(null)
  const targets = usePortfolioTargets(tenant)
  const standards = useQuery({ queryKey: ["standards", "library", tenantId], queryFn: () => listStandards(tenant), enabled: !!tenantId && section === "standards" })
  const adoptions = useQuery({ queryKey: ["standards", "adoptions", tenantId], queryFn: () => listAdoptions(tenant), enabled: !!tenantId && section === "standards" })
  const versions = standards.data?.standards ?? []
  const records = adoptions.data?.adoptions ?? []
  const refresh = () => {
    void standards.refetch()
    void adoptions.refetch()
  }
  const view = standardsViewState({ isLoading: standards.isLoading || adoptions.isLoading, hasError: !!(standards.error ?? adoptions.error), standardsCount: versions.length, adoptionsCount: records.length })
  const loadError = standards.error ?? adoptions.error

  if (section === "customizations") {
    return (
      <div className="space-y-6">
        <CustomizationsPanel tenant={tenant} allowed={allowed} />
      </div>
    )
  }
  return (
    <div className="space-y-6">
      {!msp && <CustomizationsPanel tenant={tenant} allowed={canUse(plan, "customizations")} />}

      {view === "loading" && (
        <div aria-label={ui("standards.loadingStandards")} className="space-y-4">
          <div className="h-24 animate-pulse rounded-3xl bg-gray-100 dark:bg-gray-800" />
          <div className="h-24 animate-pulse rounded-3xl bg-gray-100 dark:bg-gray-800" />
        </div>
      )}
      {view === "error" && (
        <section role="alert" aria-label={ui("standards.standardsCouldNotBeLoaded")} className={card}>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{ui("standards.standardsCouldNotBeLoaded")}</h3>
          <p className="text-sm text-red-700 dark:text-red-400">{loadError instanceof Error ? uiKnown(loadError.message) : ui("standards.standardsCouldNotBeLoaded2")}</p>
          <div>
            <Button type="button" variant="outline" onClick={refresh}>{ui("common.retry")}</Button>
          </div>
        </section>
      )}
      {view === "empty" && !msp && (
        <section aria-label={ui("standards.noStandardsYet")} className={card}>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{ui("standards.noStandardsYet")}</h3>
          <p className="max-w-3xl text-sm text-gray-500">{ui("standards.noStandardsHaveBeenPublished")}</p>
        </section>
      )}
      {view === "empty" && msp && records.length === 0 && (
        <section aria-label={ui("standards.noAdoptionsYet")} className={card}>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{ui("standards.noAdoptionsYet")}</h3>
          <p className="max-w-3xl text-sm text-gray-500">{ui("standards.noStandardHasBeenAdopted")}</p>
        </section>
      )}

      {(msp || versions.length > 0) && <StandardsLibrary tenant={tenant} standards={versions} adoptedKeys={records.map((record) => record.standardKey)} canWrite={msp} onChanged={refresh} />}

      {records.length > 0 && (
        <section aria-label={ui("standards.adoptions")} className={card}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{msp ? ui("standards.standardsAdoptedByTenantName", { tenantName: tenant.name }) : ui("standards.storedAdoptionsReadOnly")}</h3>
            <GovernanceExportButtons kind="standards" tenantName={tenant.name} disabled={records.length === 0} buildCsv={() => standardsCsv(records.map((record) => record.state))} buildJson={(exportedAt) => standardsJson(records.map((record) => record.state), tenant.name, exportedAt)} />
          </div>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {records.map((record) => (
              <li key={record.id}>
                <button type="button" aria-pressed={selected === record.id} onClick={() => setSelected(selected === record.id ? null : record.id)} className="flex w-full flex-wrap items-center gap-3 rounded-2xl px-2 py-3 text-left hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 dark:hover:bg-gray-900">
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{record.title}</span>
                    <span className="block text-xs text-gray-500">{record.state.adoptedVersion
                      ? ui("standards.adoptedVVersionLatestV", { version: record.state.adoptedVersion, latest: record.state.latestVersion ?? "?", deviation: freshness(record.state) })
                      : ui("standards.adoptedNotYetLatestV", { latest: record.state.latestVersion ?? "?", deviation: freshness(record.state) })}</span>
                  </span>
                  {record.state.pendingUpgrade && <Chip tone="coral">{ui("standards.upgradeAvailable")}</Chip>}
                  <Chip tone={record.status === "adopted" ? "success" : record.status === "draft" ? "neutral" : "warning"}>{uiKnown(record.status)}</Chip>
                </button>
              </li>
            ))}
          </ul>
          {selected && <AdoptionPanel key={selected} tenant={tenant} adoptionId={selected} standards={versions} canWrite={msp} onChanged={refresh} />}
        </section>
      )}

      {(msp || allowed) && (
        <section aria-label={ui("standards.adoptionPortfolio")} className={card}>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100">{ui("standards.adoptionAcrossCustomers")}</h3>
          <p className="max-w-3xl text-sm text-gray-500">{ui("standards.adoptedVersionPendingUpgradeDeviation", { includedCount: targets.included.length + 1 })}{" "}{targets.excluded.length ? ui("standards.excludedCountConnectedTenantS", { excludedCount: targets.excluded.length }) : ""}</p>
          <GatedButton feature="portfolio" plan={plan} type="button" variant="outline" onClick={() => void portfolioAdoptions(tenant, targets.ids).then(setPortfolio).catch((error: unknown) => { showFeaturePlanError(error); toast(error instanceof Error ? uiKnown(error.message) : ui("common.thePortfolioCouldNotBe"), "error") })}>{ui("common.loadPortfolio")}</GatedButton>
          {portfolio && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-gray-500"><tr><th className="py-1 pr-3 font-medium">{ui("common.tenant")}</th><th className="py-1 pr-3 font-medium">{ui("standards.standard")}</th><th className="py-1 pr-3 font-medium">{ui("standards.adopted")}</th><th className="py-1 pr-3 font-medium">{ui("standards.latest")}</th><th className="py-1 font-medium">{ui("standards.deviation")}</th></tr></thead>
                <tbody>
                  {portfolio.tenants.flatMap((entry) => (entry.adoptions.length ? entry.adoptions : [null]).map((state, index) => (
                    <tr key={`${entry.tenantId}-${index}`} className="border-t border-gray-100 dark:border-gray-800">
                      <td className="py-1 pr-3 text-gray-900 dark:text-gray-100">{entry.name ?? entry.tenantId}</td>
                      <td className="py-1 pr-3 text-gray-700 dark:text-gray-300">{state?.title ?? ui("common.noneInline")}</td>
                      <td className="py-1 pr-3 text-gray-700 dark:text-gray-300">{state?.adoptedVersion ? `v${state.adoptedVersion}` : ui("standards.notYet")}</td>
                      <td className="py-1 pr-3 text-gray-700 dark:text-gray-300">{state ? state.pendingUpgrade ? ui("standards.vVersionUpgradePending", { version: state.latestVersion ?? "?" }) : `v${state.latestVersion ?? "?"}` : ""}</td>
                      <td className="py-1 text-gray-700 dark:text-gray-300">{state ? freshness(state) : ""}</td>
                    </tr>
                  )))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
