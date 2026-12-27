import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useState, type ComponentProps, type ReactNode } from "react"
import { Lock, Sparkles } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { cn } from "~/lib/utils"
import { allows, allowsAuditLog, type PlanOnlyFeature, FEATURE_PLAN, featureName, upgradeMessage, type Feature, type Plan } from "../../shared/plans"
import { PlanPromptButton } from "./PlanPromptButton"
import { PlanBadge } from "./UpgradeNote"

/**
 * How the app shows features the tenant's plan does not include (the rule for every screen):
 *
 * 1. An option inside a screen Community uses stays visible with its plan badge. It is not
 *    clickable for the action: a GatedButton explains the plan instead of failing.
 * 2. A whole paid screen shows a LockedPreview: what it does and what it would show, never a
 *    blurred result, because paid results are not computed for plans that do not include them.
 * 3. Records created on a paid plan stay readable after a downgrade; only new ones are locked.
 *
 * The main process enforces the same limits (plan-gates.ts, features/route.ts); these
 * components only explain them.
 */
export function canUse<F extends Feature>(plan: Plan | null, feature: F & PlanOnlyFeature<F>): boolean {
  return plan !== null && allows<F>(plan, feature)
}

/** A short dialog that says which plan includes a feature, with the trial, the checkout or the plans. tenantId is the tenant the prompt acts on when it is not the selected tenant. */
export function UpgradeDialog({ feature, message, open, onOpenChange, onCloseAutoFocus, tenantId }: { feature: Feature; message?: string; open: boolean; onOpenChange: (open: boolean) => void; onCloseAutoFocus?: (event: Event) => void; tenantId?: string | null }) {
  const ui = useUiText()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="pr-10">
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-coral-600" aria-hidden="true" />
            {FEATURE_PLAN[feature] === "msp" ? ui("plans.includedInTenuvaultMsp") : ui("plans.includedInTenuvaultProAnd")}
          </DialogTitle>
          <DialogDescription>{uiKnown(upgradeMessage(feature))}</DialogDescription>
          {message && message !== upgradeMessage(feature) && <p className="text-sm text-muted-foreground">{uiKnown(message)}</p>}
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {ui("common.close")}
          </Button>
          <PlanPromptButton plan={FEATURE_PLAN[feature]} source={`plan-dialog-${feature.toLowerCase()}`} onLeave={() => onOpenChange(false)} tenantId={tenantId} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

type GatedButtonProps = ComponentProps<typeof Button> & { feature: Feature; plan: Plan | null; auditLog?: false }

/**
 * A button for a paid action. When the plan includes the feature it is an ordinary button.
 * Otherwise it stays focusable and visible with its plan badge, is marked aria-disabled, and
 * a click explains the plan instead of running the action. While the plan is loading it is
 * disabled.
 */
export function GatedButton({ feature, plan, auditLog, onClick, children, className, disabled, ...props }: GatedButtonProps) {
  const [explaining, setExplaining] = useState(false)
  if (feature === "auditLog" ? allowsAuditLog(plan, auditLog) : canUse(plan, feature)) {
    return (
      <Button {...props} className={className} disabled={disabled} onClick={onClick}>
        {children}
      </Button>
    )
  }
  return (
    <>
      <Button
        {...props}
        type="button"
        aria-disabled="true"
        disabled={plan === null || disabled}
        title={uiKnown(upgradeMessage(feature))}
        className={cn("opacity-70", className)}
        onClick={() => setExplaining(true)}
      >
        {children}
        <PlanBadge feature={feature} className="ml-1" />
      </Button>
      <UpgradeDialog feature={feature} open={explaining} onOpenChange={setExplaining} />
    </>
  )
}

/**
 * The preview of a paid screen: what it does, what it would show for this tenant and which
 * plan includes it. Shown instead of results; stored records from an earlier plan may follow it.
 */
export function LockedPreview({ feature, summary, points, className, children }: { feature: Feature; summary: string; points: string[]; className?: string; children?: ReactNode }) {
  const ui = useUiText()
  return (
    <section aria-label={ui("common.featurePreview", { feature: uiKnown(featureName(feature)) })} className={cn("rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]", className)}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex size-10 items-center justify-center rounded-full bg-coral-100 text-coral-700" aria-hidden="true">
          <Lock className="h-4 w-4" />
        </span>
        <h2 className="text-lg font-medium text-gray-900">{uiKnown(featureName(feature))}</h2>
        <PlanBadge feature={feature} />
      </div>
      <p className="mt-4 max-w-3xl text-sm text-gray-600">{uiKnown(summary)}</p>
      <ul className="mt-4 max-w-3xl list-disc space-y-1.5 pl-5 text-sm text-gray-600">
        {points.map((point) => (
          <li key={point}>{uiKnown(point)}</li>
        ))}
      </ul>
      {children}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <PlanPromptButton plan={FEATURE_PLAN[feature]} source={`locked-${feature.toLowerCase()}`} />
        <span className="text-sm text-gray-500">{FEATURE_PLAN[feature] === "msp" ? ui("plans.includedInTenuvaultMsp2") : ui("plans.includedInTenuvaultProAndMsp")}</span>
      </div>
    </section>
  )
}
