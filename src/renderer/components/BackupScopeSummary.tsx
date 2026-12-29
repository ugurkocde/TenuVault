import { Link } from "react-router-dom"
import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { includedTypes, type BackupScope } from "../../shared/intune/scope"
import { MODULES, type ServiceSelection } from "../../shared/services/modules"
import type { BackupScopeSetting } from "../../shared/ipc"
import { settingsHref } from "../lib/settings-section"

export type ScopeContext = Pick<BackupScopeSetting, "readerCoverage"> & { tenantId?: string }

/** The preset only filters enabled services. A reader's permissions narrow the run again. */
export function BackupScopeSummary({ value, selection, readerCoverage, tenantId, disabled }: ScopeContext & {
  selection: ServiceSelection
  value: BackupScope
  disabled?: boolean
}) {
  const ui = useUiText()
  const off = MODULES.flatMap(module => {
    const enabled = selection.services.includes(module.id)
    const areas = module.areas.filter(area => area.optIn && (!enabled || !selection.areas?.[module.id]?.includes(area.id)))
    return [...(enabled ? [] : [module.label]), ...areas.map(area => area.label)]
  })
  const skipped = includedTypes(value, selection).filter(type => readerCoverage?.excludedTypes.includes(type.folder))
  if (!off.length && !skipped.length) return null
  const services = settingsHref("services") + (tenantId ? "&tenant=" + encodeURIComponent(tenantId) : "")
  const link = "font-medium text-blue-700 underline underline-offset-2"
  return <div className="space-y-2 rounded-xl bg-secondary/60 px-4 py-3 text-xs leading-5 text-muted-foreground">
    {off.length > 0 && <div>
      <div className="flex flex-wrap justify-between gap-x-3">
        <span className="font-medium text-foreground">{ui("scopeGuide.disabled")}</span>
        {!disabled && <Link className={link} to={services}>{ui("settings.openServicesAndPermissions")}</Link>}
      </div>
      <p>{off.map(label => uiKnown(label)).join(" · ")}</p>
    </div>}
    {skipped.length > 0 && <details className="text-amber-900 dark:text-amber-300">
      <summary className="cursor-pointer font-medium">{ui(readerCoverage?.manual ? "scopeGuide.readerAll" : "scopeGuide.readerScheduled", { total: skipped.length })}</summary>
      <ul className="my-1 list-disc pl-5">{skipped.map(type => <li key={type.folder}>{uiKnown(type.label)}</li>)}</ul>
      {!disabled && <Link className={link} to={settingsHref("background")}>{ui("settings.backupReader")}</Link>}
    </details>}
  </div>
}
