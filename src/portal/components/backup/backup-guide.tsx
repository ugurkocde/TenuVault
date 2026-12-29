import { Link } from "react-router-dom"
import { useUiText } from "@desktop/lib/i18n"
import { settingsHref } from "@desktop/lib/settings-section"
import { statusKind, type BackupSummary } from "./types"

/** Reuse the tenant's real controls. A link never starts a backup, enables a schedule or writes to Graph. */
export function BackupGuide({ tenantId, captures, run }: {
  tenantId: string
  captures: readonly BackupSummary[] | null
  run: () => void
}) {
  const ui = useUiText()
  const target = encodeURIComponent(tenantId)
  const complete = captures?.filter(backup => statusKind(backup.status) === "success" && backup.coverage === "complete" &&
    !backup.failedItemsOnly && !backup.error && !backup.notRead?.length && !backup.failedTypes?.length && !backup.skippedTypes?.length)
  const primary = "font-medium text-blue-700 underline underline-offset-2"
  const steps = [
    { action: <Link className={primary} to={settingsHref("services") + "&tenant=" + target}>{ui("settings.servicesAndPermissions")}</Link>, help: ui("scopeGuide.select") },
    { action: <Link className={primary} to={settingsHref("storage") + "&tenant=" + target + "#secondary-copies"}>{ui("settings.secondaryCopies")}</Link>, help: ui("scopeGuide.copies") },
    { action: <button type="button" className={primary} onClick={run}>{ui("common.runBackup")}</button>, help: ui("scopeGuide.capture") },
    { action: <Link className={primary} to={"/portal/backup?tab=schedule&tenant=" + target}>{ui("common.schedule")}</Link>, help: ui("scopeGuide.schedule") },
    { action: <Link className={primary} to={"/portal/drift?tenant=" + target}>{ui("common.driftDetection")}</Link>, help: ui(complete && complete.length >= 2 ? "scopeGuide.compare" : "scopeGuide.two") },
    { action: <Link className={primary} to={"/portal/backup?tab=drill&tenant=" + target}>{ui("common.recoveryDrill")}</Link>, help: ui("scopeGuide.drill") },
  ]
  return <details className="rounded-2xl border border-border bg-card px-5 py-4" open={captures?.length === 0}>
    <summary className="cursor-pointer text-sm font-medium">{ui("scopeGuide.title")}</summary>
    <ol className="mt-4 grid gap-4 text-sm sm:grid-cols-2 xl:grid-cols-3">
      {steps.map(({ action, help }, index) => <li key={index} className="flex items-start gap-3">
        <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-secondary text-xs font-medium">{index + 1}</span>
        <div>{action}<p className="mt-1 text-xs leading-5 text-muted-foreground">{help}</p></div>
      </li>)}
    </ol>
  </details>
}
