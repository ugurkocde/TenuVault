import { useUiText } from "@desktop/lib/i18n"
import { useId } from "react"
import type { ExistingPolicyAction } from "../../../shared/oib/types"
import { allows, type Feature, type Plan } from "../../../shared/plans"
import { PlanBadge } from "../UpgradeNote"

export function ExistingPolicyActionSelect({ value, onChange, feature, plan }: {
  value: ExistingPolicyAction
  onChange: (value: ExistingPolicyAction) => void
  feature?: Feature
  plan?: Plan | null
}) {
  const ui = useUiText()
  const name = useId()
  return <fieldset className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
    <legend className="mb-1 font-medium">{ui("oib.existingPolicies")} {feature && plan && !allows(plan, feature) && <PlanBadge feature={feature} />}</legend>
    <label className="flex items-center gap-2">
      <input type="radio" name={name} className="h-4 min-h-0 w-4" checked={value === "new-unassigned"} onChange={() => onChange("new-unassigned")} />
      {ui("oib.createANewUnassignedPolicy")}
    </label>
    <label className="flex items-center gap-2">
      <input type="radio" name={name} className="h-4 min-h-0 w-4" checked={value === "replace"} onChange={() => onChange("replace")} />
      {ui("common.replaceTheExistingPolicy")}
    </label>
  </fieldset>
}
