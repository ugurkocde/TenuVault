"use client"

import type { DriftChange, SettingNames } from "../../../shared/intune/drift"
import { settingLabel } from "../../../shared/intune/drift-format"
import { SettingName, SettingValue } from "../settings/setting-display"

export function ChangeList({ changes, names }: { changes: DriftChange[]; names?: SettingNames }) {
  return (
    <div className="space-y-3">
      {changes.map((change, index) => {
        const { label, path, definitionId, property } = settingLabel(change, names)
        return (
          <div key={`${change.field}-${index}`} className="space-y-1 border-l-2 border-gray-300 pl-3 text-xs">
            <SettingName settingKey={definitionId ?? path} label={label} names={names} technical={
              <>{definitionId && <div>{path}</div>}<div>Before: {JSON.stringify(change.oldValue)}</div><div>After: {JSON.stringify(change.newValue)}</div></>
            } />
            <div className="text-red-800">Before: <SettingValue value={change.oldValue} settingKey={definitionId} names={names} property={property} /></div>
            <div className="text-green-800">After: <SettingValue value={change.newValue} settingKey={definitionId} names={names} property={property} /></div>
          </div>
        )
      })}
    </div>
  )
}
