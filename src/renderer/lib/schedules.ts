import { useEffect, useState } from "react"
import type { BackupRefusal, BackupSchedule } from "../../shared/ipc"
import { describeSchedule as describeSharedSchedule, VALID_TIME } from "../../shared/schedule-slots"
import { describeCloudSchedule as describeSharedCloudSchedule } from "../../shared/cloud-backup"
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

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

const timeOptions = { hour: "2-digit", minute: "2-digit" } as const
const scheduleTimeFormatter = new Intl.DateTimeFormat(undefined, { ...timeOptions, timeZone: "UTC" })

function formatScheduleTime(time: string): string {
  // A schedule stores a wall-clock time. Use UTC to format it without shifting it.
  return VALID_TIME.test(time) ? scheduleTimeFormatter.format(new Date(`2000-01-01T${time}:00Z`)) : time
}

export function describeRecurrence(schedule: Parameters<typeof describeSharedSchedule>[0]): string {
  return describeSharedSchedule(schedule, formatScheduleTime)
}

export function describeCloudSchedule(config: Parameters<typeof describeSharedCloudSchedule>[0]): string {
  return describeSharedCloudSchedule(config, formatScheduleTime)
}

export function describeSchedule(schedule: BackupSchedule): string {
  if (schedule.lastSkipped) return schedule.lastSkipped.reason
  if (!schedule.enabled) return "Off"
  if (schedule.pausedReason) return schedule.pausedReason
  if (schedule.fallbackWeekday !== undefined) return `Every ${WEEKDAYS[schedule.fallbackWeekday]} at ${formatScheduleTime(schedule.time)} on Community`
  return describeRecurrence(schedule)
}

export function formatWhen(iso: string | null | undefined, timeZone?: string, includeZone = true): string {
  if (!iso || !Number.isFinite(new Date(iso).getTime())) return "Not scheduled"
  return new Date(iso).toLocaleString(undefined, { timeZone, weekday: "short", day: "numeric", month: "short", ...timeOptions, timeZoneName: includeZone ? "short" : undefined })
}
