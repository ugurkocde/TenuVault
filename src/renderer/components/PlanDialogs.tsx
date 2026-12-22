import { useUiText } from "@desktop/lib/i18n"
import { useSyncExternalStore } from "react"
import { useNavigate } from "react-router-dom"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { CommunityLimitError } from "../../shared/plan-errors"
import { closePlanDialog, planDialogError, subscribePlanDialog } from "../lib/plan-dialog"
import { UpgradeDialog } from "./PlanGate"
import { PlanPromptButton } from "./PlanPromptButton"

/** One plan dialog for errors from queries, mutations and direct requests. */
export function PlanDialogs() {
  const ui = useUiText()
  const error = useSyncExternalStore(subscribePlanDialog, planDialogError)
  const tenants = useTenants()
  const navigate = useNavigate()
  if (!error) return null
  if (!(error instanceof CommunityLimitError)) {
    return error.upgrade ? <UpgradeDialog feature={error.upgrade} message={error.message} open onOpenChange={closePlanDialog} /> : null
  }
  const owner = tenants.find((tenant) => tenant.credentials?.tenantId?.toLowerCase() === error.tenantId.toLowerCase())?.name || error.tenantId
  return (
    <Dialog open onOpenChange={closePlanDialog}>
      <DialogContent>
        <DialogHeader className="pr-10">
          <DialogTitle>{ui("plans.communityCoversOneTenant")}</DialogTitle>
          <DialogDescription>
            {error.existingTenant ? ui("plans.backupsOfThisTenantAre") : ui("plans.theTenantWasNotAdded")}{" "}{ui("plans.communityCoversOneTenantAnd", { owner })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={closePlanDialog}>{ui("plans.notNow")}</Button>
          <Button type="button" variant="outline" onClick={() => { closePlanDialog(); void navigate("/license") }}>{ui("common.addALicenseKey")}</Button>
          <PlanPromptButton plan="pro" source="second-tenant" onLeave={closePlanDialog} />
        </div>
      </DialogContent>
    </Dialog>
  )
}
