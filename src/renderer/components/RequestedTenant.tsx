import { useUiText } from "@desktop/lib/i18n"
import { useEffect, type ReactNode } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { useSelectedTenant, useTenants, useTenantsLoaded } from "~/contexts/TenantContext"

/** Resolve notification links before a service guard or a workflow reads the selected tenant. */
export function RequestedTenant({ children }: { children: ReactNode }) {
  const ui = useUiText()
  const { selectedTenant, setSelectedTenantId } = useSelectedTenant()
  const tenants = useTenants()
  const tenantsLoaded = useTenantsLoaded()
  const [params] = useSearchParams()
  const requested = params.get("tenant")?.toLowerCase()
  const match = requested ? tenants.find(tenant => tenant.credentials?.tenantId.toLowerCase() === requested) : undefined
  const changing = Boolean(match && match.id !== selectedTenant?.id)
  useEffect(() => {
    if (changing && match) setSelectedTenantId(match.id)
  }, [changing, match?.id, setSelectedTenantId])
  if (requested && !tenantsLoaded) return <p role="status" className="p-6 text-sm text-gray-600">{ui("requestedTenant.loadingConnectedTenants")}</p>
  if (requested && !match) return <section className="mx-auto mt-8 max-w-2xl space-y-4 rounded-3xl bg-card p-6">
    <h1 className="text-2xl font-medium text-gray-900">{ui("requestedTenant.theLinkedTenantIsNot")}</h1>
    <p className="text-sm text-gray-600">{ui("requestedTenant.openTenantsToConnectIt")}</p>
    <Link to="/portal/tenants" className="inline-flex rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">{ui("requestedTenant.openTenants")}</Link>
  </section>
  if (changing) return <p role="status" className="p-6 text-sm text-gray-600">{ui("requestedTenant.selectingTheRequestedTenant")}</p>
  return children
}
