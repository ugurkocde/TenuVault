import { useUiText } from "@desktop/lib/i18n"
import { Link } from "react-router-dom"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"

export function TenantPrompt({ description }: { description?: string }) {
  const ui = useUiText()
  const tenants = useTenants()
  const { setSelectedTenantId } = useSelectedTenant()
  return <div className="flex flex-wrap items-center gap-4 rounded-2xl bg-card p-5">
    {description && <p className="text-sm text-muted-foreground">{description}</p>}
    {tenants.length ? (
      <label className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
        {ui("common.tenant")}
        <select className="max-w-full rounded-xl border bg-background px-3 py-2" value="" onChange={event => setSelectedTenantId(Number(event.target.value))}>
          <option value="" disabled>{ui("common.chooseATenant")}</option>
          {tenants.map(tenant => <option key={tenant.id} value={tenant.id}>{tenant.name}{tenant.domain && ` (${tenant.domain})`}</option>)}
        </select>
      </label>
    ) : <Button asChild><Link to="/portal/onboarding">{ui("common.connectATenant")}</Link></Button>}
  </div>
}
