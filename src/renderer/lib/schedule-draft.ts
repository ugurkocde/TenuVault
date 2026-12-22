import { uiText } from "@desktop/lib/i18n"
import type { ScheduleInput } from "../../shared/ipc"
import type { Plan } from "../../shared/plans"
import { isCommunitySchedule, normalizeSchedule } from "../../shared/schedule-slots"

export const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0] as const
export const INTERVAL_HOURS = [1, 2, 3, 4, 6, 8, 12] as const

export function scheduleDraft(tenantId: string, frequency: ScheduleInput["frequency"]): ScheduleInput {
  return { tenantId, enabled: false, frequency, time: "02:00", weekday: 0 }
}

export function validateScheduleDraft(draft: ScheduleInput) {
  try {
    return { schedule: normalizeSchedule({
      ...draft,
      times: draft.frequency === "interval" ? undefined : draft.times,
      weekdays: draft.frequency === "weekly" ? draft.weekdays : undefined,
      weekday: draft.weekday ?? 0,
      intervalHours: draft.intervalHours ?? 1,
      monthDay: draft.monthDay ?? 1,
    }), error: null }
  } catch (error) {
    return { schedule: null, error: error instanceof Error ? error.message : uiText("scheduleDraft.checkTheScheduleSettings") }
  }
}

export const requiresScheduleUpgrade = (plan: Plan | null, schedule: ScheduleInput) =>
  plan === "community" && schedule.enabled && !isCommunitySchedule(schedule)

export function toggleScheduleWeekday(draft: ScheduleInput, day: number): Pick<ScheduleInput, "weekday" | "weekdays"> {
  const selected = draft.weekdays ?? [draft.weekday ?? 0]
  const next = selected.includes(day) ? selected.filter(value => value !== day) : [...selected, day]
  const ordered = MONDAY_FIRST.filter(value => (next.length ? next : selected).includes(value))
  return { weekday: ordered[0], weekdays: ordered.length > 1 || draft.weekdays ? ordered : undefined }
}

export function editScheduleTimes(draft: ScheduleInput, index: number, value?: string): Pick<ScheduleInput, "time" | "times"> {
  const times = [...(draft.times ?? [draft.time])]
  if (index >= 4 || (value === undefined && (index === 0 || index >= times.length))) return { time: draft.time, times: draft.times }
  if (value === undefined) times.splice(index, 1)
  else times[index] = value
  return { time: times[0]!, times: draft.times || times.length > 1 ? times : undefined }
}

export function scheduleTimeZones(selected?: string, filter = ""): string[] {
  const zones = [...new Set(["UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? []), ...(selected ? [selected] : [])])]
  const query = filter.trim().toLowerCase()
  return zones.sort().filter(zone => zone === selected || zone.toLowerCase().includes(query))
}
