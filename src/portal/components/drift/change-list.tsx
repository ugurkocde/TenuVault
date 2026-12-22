"use client"

import { useUiText } from "@desktop/lib/i18n"
import type { DriftChange, SettingNames } from "../../../shared/intune/drift"
import { REDACTED } from "../../../shared/compliance/export"
import { settingLabel } from "../../../shared/intune/drift-format"
import { SettingName, SettingValue } from "../settings/setting-display"

export function ChangeList({ changes, names }: { changes: DriftChange[]; names?: SettingNames }) {
  const ui = useUiText()
  return (
    <div className="space-y-3">
      {changes.map((change, index) => {
        const { label, path, definitionId, property } = settingLabel(change, names)
        // Same rule as the export: a secret leaf shows the marker, an absent side stays absent.
        const shown = (value: unknown) => change.secret === true && value !== undefined && value !== null ? REDACTED : value
        const oldValue = shown(change.oldValue)
        const newValue = shown(change.newValue)
        return (
          <div key={`${change.field}-${index}`} className="space-y-1 border-l-2 border-gray-300 pl-3 text-xs">
            <SettingName settingKey={definitionId ?? path} label={label} names={names} technical={
              <>{definitionId && <div>{path}</div>}<div>{ui("drift.beforeOldValue", { oldValue: JSON.stringify(oldValue) })}</div><div>{ui("drift.afterNewValue", { newValue: JSON.stringify(newValue) })}</div></>
            } />
            <div className="text-red-800">{ui("common.before2")} <SettingValue value={oldValue} settingKey={definitionId} names={names} property={property} /></div>
            <div className="text-green-800">{ui("drift.after")} <SettingValue value={newValue} settingKey={definitionId} names={names} property={property} /></div>
          </div>
        )
      })}
    </div>
  )
}
