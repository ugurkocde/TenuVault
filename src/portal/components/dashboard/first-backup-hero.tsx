import { uiKnown, uiLanguage, useUiText } from "@desktop/lib/i18n"
import { useEffect, useId, useState } from "react"
import { Link } from "react-router-dom"
import { CalendarClock, Check, X } from "lucide-react"
import { Button } from "~/components/ui/button"
import { MODULE_BY_ID } from "../../../shared/services/modules"
import type { DashboardBackup } from "~/hooks/dashboard/useDashboardStats"

export const scheduleHref = "/portal/backup?tab=schedule"
export const quietLink = "text-sm font-medium text-gray-700 underline decoration-gray-400 underline-offset-4 hover:text-gray-900"

function normalizeTenantId(tenantId: string): string {
  return tenantId.trim().toLowerCase()
}

function storageKey(tenantId: string) {
  return `tenuvault:dashboard:first-backup:${tenantId}`
}

function readRetired(key: string): boolean {
  try {
    return globalThis.window?.localStorage?.getItem(key) === "1"
  } catch {
    return false
  }
}

function writeRetired(key: string) {
  try {
    globalThis.window?.localStorage?.setItem(key, "1")
  } catch {
    /* ignore storage errors */
  }
}

/** Permanently retire the first-backup banner for a tenant (e.g. once automatic backups are turned on). */
export function retireFirstBackupHero(tenantId: string) {
  const normalized = normalizeTenantId(tenantId)
  if (!normalized) return
  writeRetired(storageKey(normalized))
}

export interface FirstBackupHeroOptions {
  /** Whether automatic/daily backups are turned on for this tenant. Retires the banner permanently once true. */
  scheduleEnabled?: boolean
  /** Wait until schedule state has loaded before showing, so a scheduled tenant never flashes the banner. */
  schedulesReady?: boolean
}

/**
 * The banner greets a tenant's first backup only. `history` is the summary of all its backups, null
 * while they cannot be read. A backup completed with warnings, by this version or an earlier one,
 * is an earlier backup too, so a tenant that had one is never greeted again. Dismissal or turning on
 * automatic backups retires the banner permanently for that tenant.
 */
export function useFirstBackupHero(
  tenantId: string,
  history: { completed: number } | null | undefined,
  options: FirstBackupHeroOptions = {},
) {
  const normalizedTenantId = normalizeTenantId(tenantId)
  const completed = history?.completed ?? 0
  const scheduleEnabled = options.scheduleEnabled ?? false
  const schedulesReady = options.schedulesReady ?? false
  const key = storageKey(normalizedTenantId)
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    if (!normalizedTenantId) return
    if (completed > 1 || scheduleEnabled) writeRetired(key)
  }, [key, normalizedTenantId, completed, scheduleEnabled])

  const visible = Boolean(
    normalizedTenantId
    && completed === 1
    && schedulesReady
    && !scheduleEnabled
    && !dismissedKeys.has(key)
    && !readRetired(key),
  )

  return {
    visible,
    dismiss: () => {
      if (!normalizedTenantId) return
      writeRetired(key)
      setDismissedKeys((current) => {
        if (current.has(key)) return current
        const next = new Set(current)
        next.add(key)
        return next
      })
    },
  }
}

export function FirstBackupHero({ backup, scheduleAction, isCommunity = false, dismiss }: {
  backup: DashboardBackup
  scheduleAction: string
  isCommunity?: boolean
  dismiss: () => void
}) {
  const ui = useUiText()
  const title = useId()
  const services = (backup.capturedServices ?? []).flatMap(id => uiKnown(MODULE_BY_ID.get(id)?.label) ?? [])
  const language = uiLanguage()
  const serviceList = new Intl.ListFormat(language.startsWith("en") ? "en" : language, { style: "long", type: "conjunction" }).format(services)
  const viewHref = `/portal/backup?backup=${encodeURIComponent(backup.id)}`
  const protectedCopy = serviceList ? ui("dashboard.yourServicesSettingsAreSafely", { services: serviceList }) : ui("dashboard.yourTenantSettingsAreSafely")
  const nextStepCopy = isCommunity
    ? ui("dashboard.setUpAutomaticBackupsSo")
    : ui("dashboard.turnOnDailyBackupsSo")

  return (
    <section
      aria-labelledby={title}
      className="tv-first-backup-banner tv-first-backup-enter relative overflow-hidden rounded-3xl border px-6 py-5"
    >
      <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between xl:gap-6">
        <div className="flex min-w-0 items-start gap-4 pr-10 sm:items-center xl:pr-0">
          <span
            aria-hidden="true"
            className="tv-first-backup-icon flex size-11 shrink-0 items-center justify-center rounded-full"
          >
            <Check className="size-5 stroke-[2.25]" />
          </span>
          <div className="min-w-0">
            <h2 id={title} className="text-xl font-medium tracking-tight text-gray-900">
              {ui("common.yourFirstBackupIsDone")}
            </h2>
            <p className="mt-1 max-w-2xl text-sm leading-relaxed text-gray-600">
              {`${protectedCopy} ${nextStepCopy}`}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2.5 sm:pl-15 xl:pl-0" data-no-select>
          <Button asChild className="bg-blue-600 text-white hover:bg-blue-700">
            <Link to={scheduleHref}>
              <CalendarClock aria-hidden="true" />
              {scheduleAction}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link to={viewHref}>{ui("dashboard.viewBackup")}</Link>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={ui("dashboard.dismissFirstBackupMessage")}
            className="absolute right-4 top-4 size-8 rounded-full text-gray-500 hover:text-gray-900 xl:static xl:ml-1"
            onClick={dismiss}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>
    </section>
  )
}
