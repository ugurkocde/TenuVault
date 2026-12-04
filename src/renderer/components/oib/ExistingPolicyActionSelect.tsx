import type { ExistingPolicyAction } from "../../../shared/oib/types"

export function ExistingPolicyActionSelect({ value, onChange }: { value: ExistingPolicyAction; onChange: (value: ExistingPolicyAction) => void }) {
  return <label className="flex flex-col gap-1 text-sm text-gray-700 dark:text-gray-300">
    Existing policies
    <select className="h-10 rounded-xl border border-gray-200 bg-white px-3 dark:border-gray-700 dark:bg-gray-900"
      value={value} onChange={event => onChange(event.target.value === "replace" ? "replace" : "new-unassigned")}>
      <option value="new-unassigned">Create a new, unassigned policy</option>
      <option value="replace">Replace the existing policy</option>
    </select>
  </label>
}
