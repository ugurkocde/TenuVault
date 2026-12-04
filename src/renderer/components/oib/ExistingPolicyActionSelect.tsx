import { useId } from "react"
import type { ExistingPolicyAction } from "../../../shared/oib/types"
import { allows, type Feature, type Plan } from "../../../shared/plans"
import { PlanBadge } from "../UpgradeNote"

export function ExistingPolicyActionSelect({ value, onChange, replaceFeature, plan }: {
  value: ExistingPolicyAction
  onChange: (value: ExistingPolicyAction) => void
  replaceFeature?: Feature
  plan?: Plan | null
}) {
  const name = useId()
  return <fieldset className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
    <legend className="mb-1 font-medium">Existing policies</legend>
    <label className="flex items-center gap-2">
      <input type="radio" name={name} className="h-4 min-h-0 w-4" checked={value === "new-unassigned"} onChange={() => onChange("new-unassigned")} />
      Create a new, unassigned policy
    </label>
    <label className="flex items-center gap-2">
      <input type="radio" name={name} className="h-4 min-h-0 w-4" checked={value === "replace"} onChange={() => onChange("replace")} />
      Replace the existing policy {replaceFeature && plan && !allows(plan, replaceFeature) && <PlanBadge feature={replaceFeature} />}
    </label>
  </fieldset>
}
