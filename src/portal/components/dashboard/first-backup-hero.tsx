import { useEffect, useId, useState } from "react"
import { Link } from "react-router-dom"
import { CalendarClock, Check, X } from "lucide-react"
import { Button } from "~/components/ui/button"
import { MODULE_BY_ID } from "../../../shared/services/modules"
import type { DashboardBackup } from "~/hooks/dashboard/useDashboardStats"

export const scheduleHref = "/portal/backup?tab=schedule"
export const quietLink = "text-sm font-medium text-gray-700 underline decoration-gray-400 underline-offset-4 hover:text-gray-900"

/**
 * The card greets a tenant's first backup only. `history` is the summary of all its backups, null
 * while they cannot be read. A backup completed with warnings, by this version or an earlier one,
 * is an earlier backup too, so a tenant that had one is never greeted again.
 */
export function useFirstBackupHero(tenantId: string, history: { completed: number } | null | undefined) {
  const completed = history?.completed ?? 0
  const key = `tenuvault:dashboard:first-backup:${tenantId}`
  const [dismissed, setDismissed] = useState<string>()
  useEffect(() => {
    if (tenantId && completed > 1) localStorage.setItem(key, "1")
  }, [key, tenantId, completed])
  const visible = !!tenantId && completed === 1 && dismissed !== key && globalThis.window?.localStorage.getItem(key) !== "1"
  return {
    visible,
    dismiss: () => {
      localStorage.setItem(key, "1")
      setDismissed(key)
    },
  }
}

export function FirstBackupHero({ backup, scheduleAction, dismiss }: {
  tenantId: string
  backup: DashboardBackup
  scheduleAction: string | null
  dismiss: () => void
}) {
  const title = useId()
  const services = (backup.capturedServices ?? []).flatMap(id => MODULE_BY_ID.get(id)?.label ?? [])
  const serviceList = new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(services)
  const count = backup.policiesBackedUp
  const parts = [`${count.toLocaleString()} ${count === 1 ? "policy" : "policies"}`]
  if (backup.inventoryBackedUp) parts.push(`${backup.inventoryBackedUp.toLocaleString()} inventory objects`)
  const viewHref = `/portal/backup?backup=${encodeURIComponent(backup.id)}`
  return (
    <section aria-labelledby={title} className="relative mx-auto max-w-[640px] rounded-3xl border border-gray-200 bg-white px-6 py-6 text-center shadow-sm">
      <Button type="button" variant="ghost" size="icon" aria-label="Dismiss first backup message" className="absolute right-3 top-3 size-8 rounded-full" onClick={dismiss}><X aria-hidden /></Button>
      <div className="mx-auto grid size-12 place-items-center rounded-full bg-green-50 text-green-700"><Check className="size-6" aria-hidden /></div>
      <h2 id={title} className="mt-3 text-2xl font-medium tracking-tight text-gray-900">Your first backup is done</h2>
      <p className="mt-1 text-sm text-gray-600">{parts.join(" and ")}{serviceList && ` from ${serviceList}`}</p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-2" data-no-select>
        <Button asChild className="min-h-11 min-w-52 rounded-full bg-blue-600 text-white hover:bg-blue-700">
          <Link to={scheduleAction ? scheduleHref : viewHref}>{scheduleAction ? <><CalendarClock aria-hidden />{scheduleAction}</> : "View backup"}</Link>
        </Button>
        {scheduleAction && <Link to={viewHref} className={quietLink}>View backup</Link>}
      </div>
    </section>
  )
}
