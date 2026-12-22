import { useUiText } from "@desktop/lib/i18n"
import { useRef } from "react"
import { organizationLicenseRefusal } from "../../shared/trial-notices"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { TenantTrialOptions, TrialHealthNotice } from "./TenantTrial"
import { ExternalLink } from "lucide-react"
import { Button } from "~/components/ui/button"
import { bridge } from "../lib/bridge"
import { useLicense } from "../lib/license"
import type { TenantLicenseStatus } from "../../shared/ipc"
import { openCheckout, planPromptAction } from "../lib/purchase"

// The license status, or null outside a LicenseProvider. useLicense reads the context once
// either way, so catching its error keeps the hook order.
function useStatusIfProvided() {
  try {
    return useLicense().status
  } catch {
    return null
  }
}

function useTenantIfProvided() {
  try { return useSelectedTenant().selectedTenant?.credentials?.tenantId?.toLowerCase() } catch { return undefined }
}

/** Show tenant trials and resumptions beside the purchase action when eligible. */
export function PlanPromptButton({
  plan,
  source,
  onLeave,
  variant,
  size,
  tenantId: contextTenantId,
}: {
  plan: "pro" | "msp"
  source: string
  tenantId?: string | null
  onLeave?: () => void
  variant?: "default" | "outline"
  size?: "default" | "sm"
}) {
  const ui = useUiText()
  const status = useStatusIfProvided()
  const selectedTenantId = useTenantIfProvided()
  const tenantId = contextTenantId === undefined ? selectedTenantId : contextTenantId?.toLowerCase()
  const prompted = status && !status.hasKey && plan === "pro" ? status : null
  const here = (t: TenantLicenseStatus) => Boolean(tenantId) && t.tenantId === tenantId && t.signedIn && !t.entitled && !t.activated
  // A new trial needs the trial switch, and a tenant whose organization license was shared through
  // another app registration gets none. A trial this installation ended early is offered
  // again without it: an installation with a license for another tenant never learns the
  // switch, and the service refuses the resume itself while trials are off.
  const eligible = prompted?.tenants.find(t => here(t) && (t.trialCanResume || (prompted.tenantTrialsEnabled && !organizationLicenseRefusal(t) && !(t.trialRefusalPermanent ?? Boolean(t.trialRefusal)))))
  // A resume the service refuses for good ends the offer. The prompt keeps that tenant's
  // trial options mounted, so the reason stays on screen next to Buy Pro.
  const resumeOffered = useRef<string | undefined>(undefined)
  if (eligible?.trialCanResume) resumeOffered.current = eligible.tenantId
  const shown = eligible ?? (resumeOffered.current ? prompted?.tenants.find(t => t.tenantId === resumeOffered.current && here(t)) : undefined)
  const action = planPromptAction(status, plan)
  const purchase = action === "checkout" ? (
    <Button type="button" variant={variant} size={size} onClick={() => void openCheckout(source, { plan })}>
      <ExternalLink className="h-4 w-4" aria-hidden="true" />
      {plan === "msp" ? ui("plans.buyMsp") : ui("common.buyPro")}
    </Button>
  ) : (
    <Button type="button" variant={variant} size={size} onClick={() => void bridge.license.open("buy", { source })}>
      <ExternalLink className="h-4 w-4" aria-hidden="true" />
      {ui("common.seePlans")}
    </Button>
  )
  if (!shown && prompted?.trialHealthUnavailable && !prompted.tenants.some(t => t.activated)) return <span className="inline-flex flex-wrap items-center gap-3">{purchase}<TrialHealthNotice /></span>
  return shown ? <span className="inline-flex flex-wrap items-center gap-3">
    {purchase}
    <TenantTrialOptions tenantId={shown.tenantId} compact variant={variant} size={size} onStarted={onLeave} />
  </span> : purchase
}
