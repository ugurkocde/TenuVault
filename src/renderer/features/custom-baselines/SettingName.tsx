import type { SettingNames } from "../../../shared/intune/drift"
import { settingNameOf } from "../../../shared/intune/drift-format"

/** The Settings Catalog name of a stored setting key (`<id>` or `<id>#<index>`), when the catalog lists it. */
export const nameOfKey = (settingKey: string, names?: SettingNames) => settingNameOf(settingKey.replace(/#.*$/, ""), names)

/** A setting key with its Settings Catalog name above it; the key alone when no name is known. */
export function SettingName({ settingKey, names }: { settingKey: string; names?: SettingNames | undefined }) {
  const name = nameOfKey(settingKey, names)
  return (
    <>
      {name && <span className="block text-gray-900 dark:text-gray-100">{name}</span>}
      <span className={`block break-all font-mono ${name ? "text-[11px] text-gray-500" : "text-gray-800 dark:text-gray-200"}`}>{settingKey}</span>
    </>
  )
}
