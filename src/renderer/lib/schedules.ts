import { uiKnown, uiLanguage, uiLocale, uiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import type { BackupRefusal, BackupSchedule, ScheduleInput } from "../../shared/ipc"
import { VALID_TIME } from "../../shared/schedule-slots"
import type { CloudBackupConfig } from "../../shared/cloud-backup"
import { bridge } from "./bridge"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface SchedulesState {
  schedules: BackupSchedule[]
  /** The last read failure. While set, `schedules` may be stale or empty, never "no schedules". */
  error: string | null
  /** True until the first read (or change event) settles. Callers must not save over unknown state. */
  loading: boolean
  reload: () => void
}

/** Live list of backup schedules from the main process. */
export function useSchedules(): SchedulesState {
  const [schedules, setSchedules] = useState<BackupSchedule[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    let cancelled = false
    // A change event carries fresher data than a read still in flight, so it supersedes it:
    // the older read must then neither overwrite the list nor resurrect an error.
    let generation = 0
    const mine = ++generation
    bridge.schedules.list().then(
      (next) => { if (!cancelled && generation === mine) { setSchedules(next); setError(null); setLoading(false) } },
      (failure: unknown) => { if (!cancelled && generation === mine) { setError(errorMessage(failure)); setLoading(false) } },
    )
    const unsubscribe = bridge.schedules.onChanged((next) => { generation++; setSchedules(next); setError(null); setLoading(false) })
    return () => { cancelled = true; unsubscribe() }
  }, [reloads])
  return { schedules, error, loading, reload: () => setReloads((count) => count + 1) }
}

export interface RefusalsState {
  refusals: BackupRefusal[]
  /** The last read failure. While set, `refusals` may be stale or empty, never "none". */
  error: string | null
  reload: () => void
}

/** Backups refused by license or schedule checks, newest first, kept on this device. */
export function useRefusals(tenantId: string): RefusalsState {
  const [refusals, setRefusals] = useState<BackupRefusal[]>([])
  const [error, setError] = useState<string | null>(null)
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    let cancelled = false
    // Only the newest read may settle state: an older read finishing after a change-triggered
    // one must neither overwrite its result nor resurrect its error.
    let generation = 0
    const load = () => {
      const mine = ++generation
      bridge.schedules.refusals(tenantId).then(
        (next) => { if (!cancelled && generation === mine) { setRefusals(next); setError(null) } },
        (failure: unknown) => { if (!cancelled && generation === mine) setError(errorMessage(failure)) },
      )
    }
    load()
    const unsubscribe = bridge.schedules.onRefusalsChanged(load)
    return () => { cancelled = true; unsubscribe() }
  }, [tenantId, reloads])
  return { refusals, error, reload: () => setReloads((count) => count + 1) }
}

/** The name of a weekday, 0 for Sunday, in the interface language. */
export function weekdayName(day: number, weekday: "long" | "short" = "long"): string {
  // 2 January 2000 was a Sunday.
  return new Intl.DateTimeFormat(uiLanguage(), { weekday, timeZone: "UTC" }).format(Date.UTC(2000, 0, 2 + day))
}

const timeOptions = { hour: "2-digit", minute: "2-digit" } as const

function formatScheduleTime(time: string): string {
  // A schedule stores a wall-clock time. Use UTC to format it without shifting it.
  return VALID_TIME.test(time) ? new Intl.DateTimeFormat(uiLocale(), { ...timeOptions, timeZone: "UTC" }).format(new Date(`2000-01-01T${time}:00Z`)) : time
}

type Recurrence = Pick<ScheduleInput, "frequency" | "time" | "times" | "weekday" | "weekdays" | "intervalHours" | "monthDay" | "timeZone">

function recurrenceText(schedule: Recurrence): string {
  if (schedule.frequency === "interval") {
    return uiText("schedules.everyCountHoursFromTime", { count: schedule.intervalHours, time: formatScheduleTime(schedule.time) })
  }
  const language = uiLanguage()
  // American English keeps the serial comma these descriptions always had.
  const times = new Intl.ListFormat(language.startsWith("en") ? "en" : language).format((schedule.times ?? [schedule.time]).map(formatScheduleTime))
  if (schedule.frequency === "daily") return uiText("schedules.dailyAtTimes", { times })
  if (schedule.frequency === "monthly") {
    return schedule.monthDay === -1
      ? uiText("schedules.monthlyOnTheLastDay", { times })
      : uiText("schedules.monthlyOnDayDayAt", { day: schedule.monthDay, times })
  }
  const days = schedule.weekdays ?? [schedule.weekday ?? 0]
  return days.length === 1
    ? uiText("schedules.weeklyOnDayAtTimes", { day: weekdayName(days[0]!), times })
    : uiText("schedules.daysAtTimes", { days: days.map((day) => weekdayName(day, "short")).join(", "), times })
}

const withZone = (text: string, timeZone: string | undefined) => timeZone ? `${text} (${timeZone})` : text

export function describeRecurrence(schedule: Recurrence): string {
  return withZone(recurrenceText(schedule), schedule.timeZone)
}

export function describeCloudSchedule(config: CloudBackupConfig): string {
  if (!config.linked) return uiText("schedules.setUpInAzureSchedule")
  if (config.time) return describeRecurrence(config)
  switch (config.frequency) {
    case "interval": return withZone(uiText("schedules.hourlyInAzure"), config.timeZone)
    case "daily": return withZone(uiText("schedules.dailyInAzure"), config.timeZone)
    case "weekly": return withZone(uiText("schedules.weeklyInAzure"), config.timeZone)
    case "monthly": return withZone(uiText("schedules.monthlyInAzure"), config.timeZone)
  }
}

export function describeSchedule(schedule: BackupSchedule): string {
  if (schedule.lastSkipped) return uiKnown(schedule.lastSkipped.reason)
  if (!schedule.enabled) return uiText("common.off")
  if (schedule.pausedReason) return uiKnown(schedule.pausedReason)
  if (schedule.fallbackWeekday !== undefined) return uiText("schedules.everyWeekdayAtTimeOn", { weekday: weekdayName(schedule.fallbackWeekday), time: formatScheduleTime(schedule.time) })
  return describeRecurrence(schedule)
}

export function formatWhen(iso: string | null | undefined, timeZone?: string, includeZone = true): string {
  if (!iso || !Number.isFinite(new Date(iso).getTime())) return uiText("common.notScheduled")
  return new Date(iso).toLocaleString(uiLocale(), { timeZone, weekday: "short", day: "numeric", month: "short", ...timeOptions, timeZoneName: includeZone ? "short" : undefined })
}
