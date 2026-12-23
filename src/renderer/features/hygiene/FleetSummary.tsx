import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useMemo } from "react"
import { useMutation } from "@tanstack/react-query"
import { Building2 } from "lucide-react"
import { useTenants, type Tenant } from "~/contexts/TenantContext"
import type { Plan } from "../../../shared/plans"
import { GatedButton } from "../../components/PlanGate"
import { tenantLicense, tenantPlan, useLicense } from "../../lib/license"
import { formatDate, loadFleet } from "./api"

/**
 * MSP fleet summary: per customer counts and the open definite queue, each from that
 * customer's own stored findings. Tenants without MSP are listed as not included.
 */
export function FleetSummary({ tenant, plan }: { tenant: Tenant; plan: Plan | null }) {
  const ui = useUiText()
  const tenants = useTenants()
  const { status } = useLicense()
  const selectedId = tenant.credentials?.tenantId?.toLowerCase()
  const { included, excluded } = useMemo(() => {
    const others = tenants.filter((candidate) => candidate.credentials?.tenantId && candidate.credentials.tenantId.toLowerCase() !== selectedId)
    const licensed = (candidate: Tenant) => tenantPlan(tenantLicense(status, candidate.credentials?.tenantId)) === "msp"
    return { included: others.filter(licensed), excluded: others.filter((candidate) => !licensed(candidate)) }
  }, [tenants, status, selectedId])
  const load = useMutation({ mutationFn: () => loadFleet(tenant, included.map((candidate) => candidate.credentials!.tenantId!)) })

  return (
    <section aria-label={ui("hygiene.fleetHygieneSummary")} className="space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-lg font-medium text-gray-900">
            <Building2 className="h-4 w-4 text-gray-500" aria-hidden="true" />
            {ui("hygiene.fleetSummary")}
          </h3>
          <p className="text-sm text-gray-500">{ui("hygiene.storedFindingsPerCustomerTenant")}</p>
        </div>
        <GatedButton feature="portfolio" plan={plan} variant="outline" size="sm" disabled={load.isPending} onClick={() => load.mutate()}>
          {load.isPending ? ui("common.loading") : load.data ? ui("hygiene.refreshFleet") : ui("hygiene.loadFleetSummary")}
        </GatedButton>
      </div>
      {excluded.length > 0 && <p className="text-xs text-gray-500">{ui("common.notIncludedNoMspLicense", { tenants: excluded.map((candidate) => candidate.name).join(", ") })}</p>}
      {load.error && <p className="text-sm text-red-700 dark:text-red-400">{load.error instanceof Error ? uiKnown(load.error.message) : ui("hygiene.theFleetSummaryCouldNot")}</p>}
      {load.data && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("common.tenant")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("hygiene.collected")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("hygiene.openDefinite")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("hygiene.openPossible")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{ui("hygiene.reviewed")}</th>
                <th scope="col" className="py-2 font-medium">{ui("hygiene.topOfQueue")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {load.data.tenants.map((row) => (
                <tr key={row.tenantId}>
                  <td className="py-2 pr-4 text-gray-800">{row.name}</td>
                  <td className="py-2 pr-4 text-gray-700">{row.latestScan ? row.latestScan.completeness === "partial" ? ui("hygiene.datePartial", { date: formatDate(row.latestScan.collectedAt) }) : formatDate(row.latestScan.collectedAt) : ui("hygiene.neverScanned")}</td>
                  <td className="py-2 pr-4 tabular-nums text-gray-900">{row.latestScan ? row.counts.openDefinite : ui("common.unknown")}</td>
                  <td className="py-2 pr-4 tabular-nums text-gray-700">{row.latestScan ? row.counts.openPossible : ui("common.unknown")}</td>
                  <td className="py-2 pr-4 tabular-nums text-gray-700">{row.counts.acknowledged + row.counts.falsePositive}</td>
                  <td className="py-2 text-gray-700">{uiKnown(row.queue[0]?.title) ?? (row.latestScan ? ui("hygiene.nothingOpen") : "")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
