import { useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "../components/TenantPrompt"
import { IntunePageGuard } from "../components/IntunePageGuard"
import { RequestedTenant } from "../components/RequestedTenant"
import { Suspense, useEffect } from "react"
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { cn } from "~/lib/utils"
import { HUBS } from "../features/hubs"
import { canUse, LockedPreview } from "../components/PlanGate"
import { PlanBadge } from "../components/UpgradeNote"
import { useLicense, useTenantPlan } from "../lib/license"

/**
 * One hub of roadmap workflows (Governance, Changes, Recovery, Operations) for the selected
 * tenant. Each tab is a screen; a tab the plan does not include shows its locked preview and,
 * below it, whatever that screen stored on an earlier plan.
 */
export default function HubPage({ hubId }: { hubId: string }) {
  const { tabId } = useParams()
  const { search } = useLocation()
  // Keep the tenant and backup on links made before Documentation had its own hub.
  if (hubId === "reports" && (tabId === "documentation" || tabId === "evidence")) {
    const target = tabId === "documentation" ? "export" : "evidence"
    return <Navigate to={{ pathname: "/portal/documentation/" + target, search }} replace />
  }
  return <RequestedTenant><HubContent hubId={hubId} /></RequestedTenant>
}

function HubContent({ hubId }: { hubId: string }) {
  const ui = useUiText()
  const { tabId } = useParams()
  const { selectedTenant, setSelectedTenantId } = useSelectedTenant()
  const tenants = useTenants()
  // Links from background task notifications name the tenant the work ran for.
  const [params, setParams] = useSearchParams()
  const requestedTenant = params.get("tenant")?.toLowerCase()
  useEffect(() => {
    if (!requestedTenant || !tenants.length) return
    const match = tenants.find((tenant) => tenant.credentials?.tenantId.toLowerCase() === requestedTenant)
    if (match && match.id !== selectedTenant?.id) setSelectedTenantId(match.id)
    setParams(previous => {
      previous.delete("tenant")
      if (previous.has("backup")) previous.set("sourceTenant", requestedTenant)
      return previous
    }, { replace: true })
  }, [requestedTenant, tenants])
  const plan = useTenantPlan(selectedTenant?.credentials?.tenantId)
  // Once the license status is known, a tenant without a usable plan (not signed in or not
  // covered) sees what each screen does instead of an empty page.
  const { status } = useLicense()
  const known = status !== null
  const hub = HUBS.find((candidate) => candidate.id === hubId)
  if (!hub) return <Navigate to="/portal/dashboard" replace />
  const tab = hub.tabs.find(candidate => candidate.id === tabId) ?? hub.tabs[0]!
  const allowed = tab.feature === "community" ? plan !== null : canUse(plan, tab.feature)
  const intune = hubId === "changes" || (hubId === "governance" && !["deviations", "customizations"].includes(tab.id))
  const documentation = hubId === "documentation"
  const sourceTenant = params.get("sourceTenant")?.toLowerCase()
  const backup = params.get("backup")
  const backupSearch = documentation && backup && sourceTenant && sourceTenant === selectedTenant?.credentials?.tenantId.toLowerCase()
    ? new URLSearchParams({ backup, sourceTenant }).toString() : ""
  const screenKey = documentation
    ? JSON.stringify([tab.id, selectedTenant?.id, selectedTenant?.credentials?.tenantId, selectedTenant?.resources?.storageAccountName, plan])
    : `${tab.id}:${selectedTenant?.id}`
  const content = selectedTenant && <>
    {known && !allowed && tab.feature !== "community" && <LockedPreview feature={tab.feature} summary={ui(tab.summary)} points={tab.points.map((point) => ui(point))} />}
    <Suspense fallback={<div className="h-24 animate-pulse rounded-3xl bg-card" />}>
      <tab.Component key={screenKey} tenant={selectedTenant} plan={plan} allowed={allowed} />
    </Suspense>
  </>

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 p-6 lg:p-8">
      <div>
        <h1 className="text-4xl font-light tracking-tight text-gray-900">{ui(hub.title)}</h1>
        <p className="mt-2 text-sm text-gray-600">
          {ui(hub.description)}
          {selectedTenant ? ` ${ui("hub.tenantTenantName", { tenantName: selectedTenant.name })}` : ""}
        </p>
      </div>

      {hub.tabs.length > 1 && (
      <nav aria-label={ui("hub.pageSections", { page: ui(hub.title) })} className="flex flex-wrap gap-2">
        {hub.tabs.map((candidate) => (
          <Link
            key={candidate.id}
            to={{
              pathname: `/portal/${hub.id}/${candidate.id}`,
              search: candidate.id === "export" || candidate.id === "compare" ? backupSearch : "",
            }}
            aria-current={candidate.id === tab.id ? "page" : undefined}
            className={cn(
              "flex h-10 items-center gap-2 rounded-full px-4 text-sm font-medium transition-colors",
              candidate.id === tab.id ? "bg-primary text-primary-foreground" : "bg-card text-gray-700 hover:bg-secondary",
            )}
          >
            {ui(candidate.label)}
            {known && candidate.feature !== "community" && !canUse(plan, candidate.feature) && <PlanBadge feature={candidate.feature} />}
          </Link>
        ))}
      </nav>
      )}

      {!selectedTenant ? (
        <TenantPrompt />
      ) : (
        intune ? <IntunePageGuard>{content}</IntunePageGuard> : content
      )}
    </div>
  )
}
