import { uiKnown, uiPercent, useUiText } from "@desktop/lib/i18n"
import { useMemo } from "react"
import { Link } from "react-router-dom"
import { useMutation } from "@tanstack/react-query"
import { Building2 } from "lucide-react"
import { useTenants, type Tenant } from "~/contexts/TenantContext"
import { Chip } from "~/components/dashboard/tiles"
import type { Plan } from "../../../shared/plans"
import { canUse, GatedButton } from "../../components/PlanGate"
import { tenantLicense, tenantPlan, useLicense } from "../../lib/license"
import { formatDate, formatPercent, groupUnavailable, loadPortfolio, namesLabel, type PortfolioTenant } from "./api"
import { knownSentences } from "../../lib/compliance-text"
import { cardExclusions, cisCardPath, loadPortfolioCis } from "./cis"

/**
 * MSP portfolio: scores of every connected tenant whose license includes the portfolio, each
 * with its own freshness and coverage, and a drill-down to that tenant's score detail, shown
 * in the one detail panel of the scores tab. Tenants that are not licensed for it are listed
 * as not included, never guessed. With internal CIS access each tenant's saved CIS benchmarks
 * are listed too, with the rates of that tenant's Governance CIS cards.
 */
export function PortfolioScores({ tenant, plan, onDrill }: { tenant: Tenant; plan: Plan | null; onDrill: (tenant: Tenant, frameworkId: string) => void }) {
  const ui = useUiText()
  const tenants = useTenants()
  const { status } = useLicense()
  const selectedId = tenant.credentials?.tenantId?.toLowerCase()
  const { included, excluded } = useMemo(() => {
    const others = tenants.filter((candidate) => candidate.credentials?.tenantId && candidate.credentials.tenantId.toLowerCase() !== selectedId)
    const licensed = (candidate: Tenant) => tenantPlan(tenantLicense(status, candidate.credentials?.tenantId)) === "msp"
    return { included: others.filter(licensed), excluded: others.filter((candidate) => !licensed(candidate)) }
  }, [tenants, status, selectedId])
  // CIS Benchmarks cards follow the plan, like the CIS page: Pro and MSP include them.
  const cisAccess = canUse(plan, "baselineAllPlatforms")
  const load = useMutation({
    mutationFn: async () => {
      const targets = included.map((candidate) => candidate.credentials!.tenantId!)
      const [scores, cis] = await Promise.all([loadPortfolio(tenant, targets), loadPortfolioCis(cisAccess, [tenant.credentials!.tenantId!, ...targets])])
      return { ...scores, cis }
    },
  })
  const byId = (id: string) => tenants.find((candidate) => candidate.credentials?.tenantId?.toLowerCase() === id)

  return (
    <section aria-label={ui("scores.portfolioScores")} className="space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-lg font-medium text-gray-900">
            <Building2 className="h-4 w-4 text-gray-500" aria-hidden="true" />
            {ui("common.portfolio")}
          </h3>
          <p className="text-sm text-gray-500">{ui("scores.scoresPerCustomerTenantFrom")}</p>
        </div>
        <GatedButton feature="portfolio" plan={plan} variant="outline" size="sm" disabled={load.isPending} onClick={() => load.mutate()}>
          {load.isPending ? ui("common.loading") : load.data ? ui("common.refreshPortfolio") : ui("common.loadPortfolio")}
        </GatedButton>
      </div>
      {excluded.length > 0 && <p className="text-xs text-gray-500">{ui("common.notIncludedNoMspLicense", { tenants: excluded.map((candidate) => candidate.name).join(", ") })}</p>}
      {load.error && <p className="text-sm text-red-700">{load.error instanceof Error ? uiKnown(load.error.message) : ui("common.thePortfolioCouldNotBe")}</p>}
      {load.data && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("common.tenant")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("common.framework")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("scores.score")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("common.coverage")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("common.assessed")}</th>
                <th scope="col" className="py-2 font-medium"><span className="sr-only">{ui("scores.drillDown")}</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {load.data.tenants.flatMap((row: PortfolioTenant) => {
                const assessed = row.frameworks.filter((framework) => framework.state !== "not-assessed" && framework.state !== "unavailable")
                const failed = row.frameworks.filter((framework) => framework.state === "unavailable")
                const name = row.tenantName ?? row.tenantId
                const cis = load.data.cis.get(row.tenantId.toLowerCase())
                // CIS benchmarks are listed with the rate of the tenant's CIS card; CIS checks configuration, so there is no coverage.
                const cisRows = [...(cis?.cards ?? []).map((card) => (
                  <tr key={`${row.tenantId}:cis:${card.key}`}>
                    <td className="py-2 pr-4 text-gray-800">{name}</td>
                    <td className="py-2 pr-4 text-gray-700">
                      {card.title}
                      <span className="block text-xs text-gray-500">{card.version ? ui("scores.cisBenchmarksVersionVersion", { version: card.version }) : ui("common.cisBenchmarks")}</span>
                    </td>
                    <td className="py-2 pr-4 tabular-nums text-gray-900">
                      {card.levels.length ? card.levels.map((level) => (
                        <span key={level.level} className="block">
                          {level.rate === null ? ui("scores.levelLevelNotAvailable", { level: level.level }) : ui("common.levelLevelRate", { level: level.level, rate: uiPercent(level.rate) })}
                          <span className="block text-xs text-gray-500">{uiKnown(level.label)}</span>
                          {/* The rate with exclusions and its date, as the CIS card shows them. */}
                          {level.withExclusions !== null && <span className="block text-xs text-gray-700">{cardExclusions(level)}<span className="block text-gray-500">{ui("common.exclusionsAsOfExclusionsAs", { exclusionsAsOf: formatDate(`${level.exclusionsAsOf}T00:00:00`) })}</span></span>}
                        </span>
                      )) : ui("common.notAvailable")}
                    </td>
                    <td className="py-2 pr-4 text-xs text-gray-500">{ui("scores.notCountedCisChecksConfiguration")}</td>
                    <td className="py-2 pr-4 text-gray-700">{formatDate(card.assessedAt)}</td>
                    <td className="py-2 text-right">
                      <Link to={cisCardPath(card, row.tenantId.toLowerCase() === selectedId ? undefined : row.tenantId)} aria-label={ui("scores.openCardTitleForName", { cardTitle: card.title, name })} className="text-sm font-medium text-gray-800 underline underline-offset-2 hover:text-gray-950">{ui("common.open")}</Link>
                    </td>
                  </tr>
                )), ...(cis?.error ? [
                  <tr key={`${row.tenantId}:cis:error`}>
                    <td className="py-2 pr-4 text-gray-800">{name}</td>
                    <td colSpan={5} className="py-2 text-gray-500">{ui("scores.cisBenchmarksUnavailableError", { error: cis.error })}</td>
                  </tr>,
                ] : [])]
                // Frameworks that failed for the same reason are one row, not one row each.
                const errorRows = (row.error ? [{ message: row.error, names: [] as string[] }] : groupUnavailable(failed)).map((group) => (
                  <tr key={`${row.tenantId}:error:${group.message}`}>
                    <td className="py-2 pr-4 text-gray-800">{name}</td>
                    <td colSpan={4} className="py-2 text-gray-500">{group.names.length ? ui("scores.frameworksUnavailableMessage", { frameworks: namesLabel(group.names), message: uiKnown(group.message) }) : uiKnown(group.message)}</td>
                    <td className="py-2 text-right">
                      <button type="button" className="text-sm font-medium text-gray-800 underline underline-offset-2 hover:text-gray-950" disabled={load.isPending} onClick={() => load.mutate()}>{ui("common.retry")}</button>
                    </td>
                  </tr>
                ))
                if (!row.error && !assessed.length && !failed.length) {
                  if (cisRows.length) return cisRows
                  return [
                    <tr key={row.tenantId}>
                      <td className="py-2 pr-4 text-gray-800">{name}</td>
                      <td colSpan={5} className="py-2 text-gray-500">{ui("scores.noSavedComparisonYet")}</td>
                    </tr>,
                  ]
                }
                if (row.error) return [...errorRows, ...cisRows]
                return [...assessed.map((framework) => {
                  const target = byId(row.tenantId)
                  return (
                    <tr key={`${row.tenantId}:${framework.frameworkId}`}>
                      <td className="py-2 pr-4 text-gray-800">{name}</td>
                      <td className="py-2 pr-4 text-gray-700">
                        {framework.frameworkName}
                        {framework.version && <span className="block text-xs text-gray-500">{framework.version}</span>}
                      </td>
                      <td className="py-2 pr-4 tabular-nums text-gray-900">{formatPercent(framework.score)}</td>
                      {framework.state === "history-only" ? (
                        // Results kept in history only have no score and so no coverage: the reason says why.
                        <td className="py-2 pr-4 text-xs text-gray-500">{knownSentences(framework.message) ?? ui("scores.keptInHistoryOnlyNo")}</td>
                      ) : (
                        <td className="py-2 pr-4 tabular-nums text-gray-700">
                          {formatPercent(framework.coverage, framework.score === null ? ui("common.none") : ui("common.unknown"))}
                          {framework.unknown ? <span className="block text-xs text-gray-500">{ui("scores.unknownUnknown", { unknown: framework.unknown })}</span> : null}
                        </td>
                      )}
                      <td className="py-2 pr-4 text-gray-700">
                        {formatDate(framework.assessedAt)}
                        <span className="ml-1 inline-flex gap-1">
                          {framework.stale && <Chip tone="warning">{ui("common.stale")}</Chip>}
                          {framework.partial && <Chip tone="warning">{ui("common.partial")}</Chip>}
                        </span>
                      </td>
                      <td className="py-2 text-right">
                        {target && framework.state !== "history-only" && (
                          <button type="button" aria-label={ui("scores.scoreDetailsForNameFramework", { name, frameworkName: framework.frameworkName })} className="text-sm font-medium text-gray-800 underline underline-offset-2 hover:text-gray-950" onClick={() => onDrill(target, framework.frameworkId)}>
                            {ui("common.details")}
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                }), ...errorRows, ...cisRows]
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
