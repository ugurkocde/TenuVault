import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { useEffect, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ClipboardList } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { toast } from "../../lib/toast"
import { MappingEditor } from "./MappingEditor"
import { planPromotion, promotionPolicies, PROMOTION_TYPE_OPTIONS, type Mapping, type Promotion, type ReferenceResolution } from "./api"

const fieldClass = "h-9 w-full rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"

/**
 * Steps 1 and 2 of a promotion: choose the source tenant and policies, choose for each policy
 * whether it creates a new destination policy or updates one chosen explicitly (a same name is
 * only a hint), map dependencies, and plan. Planning reads both tenants and records how each
 * reference resolved; it does not write anything.
 */
export function PromotionPlanner({ tenant, sources, blocked, onPlanned }: { tenant: Tenant; sources: Tenant[]; blocked: Promotion | null; onPlanned: (promotion: Promotion) => void }) {
  const ui = useUiText()
  const destinationId = tenant.credentials?.tenantId ?? ""
  const [sourceTenantId, setSourceTenantId] = useState(sources[0]?.credentials?.tenantId ?? "")
  const [folder, setFolder] = useState<string>("ConfigurationPolicies")
  const [selected, setSelected] = useState<Record<string, string | null>>({})
  const [includeAssignments, setIncludeAssignments] = useState(false)
  const [acknowledgeRedacted, setAcknowledgeRedacted] = useState(false)
  const [mappings, setMappings] = useState<Mapping[]>([])
  const [title, setTitle] = useState("")
  const [ticket, setTicket] = useState("")
  const [busy, setBusy] = useState(false)
  const [references, setReferences] = useState<ReferenceResolution[]>([])
  const policies = useQuery({ queryKey: ["promotion", "policies", destinationId, sourceTenantId, folder], queryFn: () => promotionPolicies(tenant, sourceTenantId, folder), enabled: !!sourceTenantId })

  // A blocked plan: show the references it resolved so they can be mapped.
  useEffect(() => {
    if (!blocked) return
    const stored = blocked.items.flatMap((item) => item.references ?? [])
    const confirmed = new Map<string, Mapping>()
    for (const { kind, sourceId, targetId, state } of stored) {
      if (targetId && (state === "mapped" || state === "mapped-unverified")) {
        confirmed.set(`${kind}:${sourceId.toLowerCase()}`, { kind, sourceId, targetId, confirmed: true })
      }
    }
    setReferences(stored)
    setMappings([...confirmed.values()])
    setSourceTenantId(blocked.sourceTenantId)
    if (blocked.items[0]?.folder) setFolder(blocked.items[0].folder)
    setSelected(Object.fromEntries(blocked.items.map((item) => [item.sourceId, item.destinationId])))
    setIncludeAssignments(blocked.includeAssignments)
    setAcknowledgeRedacted(blocked.acknowledgeRedacted === true)
    setTitle(blocked.title)
    setTicket(blocked.ticket ?? "")
  }, [blocked])

  const destination = policies.data?.destination ?? []
  const toggle = (id: string) => {
    const next = { ...selected }
    if (id in next) delete next[id]
    else if (Object.keys(next).length < 25) next[id] = null
    setSelected(next)
  }

  const plan = async () => {
    setBusy(true)
    try {
      const { promotion } = await planPromotion(tenant, { sourceTenantId, title, ticket, includeAssignments, acknowledgeRedacted, items: Object.entries(selected).map(([sourceId, destinationPolicy]) => ({ sourceId, destinationId: destinationPolicy, folder })), mappings })
      setReferences(promotion.items.flatMap((item) => item.references ?? []))
      toast(promotion.status === "blocked" ? ui("promotion.plannedWithBlockingFindingsResolve") : ui("promotion.plannedReviewTheDestinationDiff"), promotion.status === "blocked" ? "info" : "success")
      onPlanned(promotion)
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : ui("promotion.thePromotionCouldNotBe"), "error")
    } finally {
      setBusy(false)
    }
  }

  if (!sources.length) return <p className="text-sm text-gray-600">{ui("promotion.connectADevelopmentTenantWith")}</p>

  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs text-gray-500">
          {ui("promotion.sourceDevelopmentTenant")}
          <select className={fieldClass} value={sourceTenantId} onChange={(event) => { setSourceTenantId(event.target.value); setSelected({}); setMappings([]); setReferences([]); setAcknowledgeRedacted(false) }}>
            {sources.map((entry) => <option key={entry.credentials!.tenantId} value={entry.credentials!.tenantId}>{entry.name}</option>)}
          </select>
        </label>
        <div className="flex flex-col gap-1 text-xs text-gray-500">
          {ui("promotion.destinationProductionTenant")}
          <span className="flex h-9 items-center rounded-full bg-gray-100 px-3 text-sm text-gray-800 dark:bg-gray-800 dark:text-gray-100">{tenant.name}</span>
        </div>
        <label className="flex flex-col gap-1 text-xs text-gray-500">
          {ui("common.policyType")}
          <select className={fieldClass} value={folder} onChange={(event) => { setFolder(event.target.value); setSelected({}); setMappings([]); setReferences([]) }}>
            {PROMOTION_TYPE_OPTIONS.map((option) => <option key={option.folder} value={option.folder}>{ui(option.label)}</option>)}
          </select>
        </label>
      </div>
      {policies.isLoading && <div className="h-16 animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-800" />}
      {policies.error && <p className="text-sm text-red-700 dark:text-red-400">{policies.error instanceof Error ? uiKnown(policies.error.message) : ui("common.policiesCouldNotBeRead")}</p>}
      {policies.data && (
        <div className="max-h-80 overflow-y-auto rounded-2xl border border-gray-100 dark:border-gray-800">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">{ui("promotion.policiesOfTheSourceTenant")}</caption>
            <thead className="sticky top-0 bg-card text-xs text-gray-500"><tr><th className="p-2 font-normal">{ui("promotion.promote")}</th><th className="p-2 font-normal">{ui("common.sourcePolicy")}</th><th className="p-2 font-normal">{ui("promotion.inTheDestination")}</th></tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {policies.data.source.map((policy) => {
                const chosen = policy.id in selected
                const sameName = destination.filter((entry) => entry.name.trim().toLowerCase() === policy.name.trim().toLowerCase())
                return (
                  <tr key={policy.id}>
                    <td className="p-2"><input type="checkbox" className="h-4 w-4" aria-label={ui("promotion.promotePolicyName", { policyName: policy.name })} checked={chosen} onChange={() => toggle(policy.id)} /></td>
                    <td className="p-2 text-gray-900 dark:text-gray-100">{policy.name}{policy.platforms ? <span className="text-xs text-gray-500"> ({policy.platforms})</span> : null}</td>
                    <td className="p-2">
                      <select className={fieldClass} disabled={!chosen} aria-label={ui("promotion.destinationForPolicyName", { policyName: policy.name })} value={selected[policy.id] ?? ""} onChange={(event) => setSelected({ ...selected, [policy.id]: event.target.value || null })}>
                        <option value="">{ui("promotion.createANewPolicy")}</option>
                        {destination.map((entry) => <option key={entry.id} value={entry.id}>{sameName.includes(entry) ? ui("promotion.updatePolicySameNameConfirm", { policy: entry.name }) : ui("promotion.updatePolicy", { policy: entry.name })}</option>)}
                      </select>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
        <input type="checkbox" className="h-4 w-4" checked={includeAssignments} onChange={(event) => setIncludeAssignments(event.target.checked)} />
        {ui("promotion.promoteAssignmentsTooAfterReviewing")}
      </label>
      <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
        <input type="checkbox" className="h-4 w-4" checked={acknowledgeRedacted} onChange={(event) => setAcknowledgeRedacted(event.target.checked)} />
        {ui("promotion.iUnderstandThatSecretsIn")}
      </label>
      {references.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{ui("promotion.dependencyMappings")}</p>
          <MappingEditor tenant={tenant} references={references} mappings={mappings} onChange={setMappings} />
        </div>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("common.title")}<input className={fieldClass} value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} placeholder={ui("promotion.forExamplePromoteOibWindows")} /></label>
        <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("promotion.ticketOrReference")}<input className={fieldClass} value={ticket} maxLength={200} onChange={(event) => setTicket(event.target.value)} placeholder={ui("common.optional")} /></label>
      </div>
      <Button type="button" size="sm" disabled={busy || !title.trim() || !Object.keys(selected).length} onClick={() => void plan()}>
        <ClipboardList className="h-4 w-4" />
        {busy ? ui("promotion.readingBothTenants") : blocked ? ui("promotion.planAgain") : ui("promotion.planPromotion")}
      </Button>
    </div>
  )
}
