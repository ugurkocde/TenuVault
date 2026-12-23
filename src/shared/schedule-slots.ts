import type { BackupSchedule, ScheduleInput } from "./ipc"

type Recurrence = Pick<ScheduleInput, "frequency" | "time" | "times" | "weekday" | "weekdays" | "intervalHours" | "monthDay" | "timeZone" | "blackout">

export const VALID_TIME = /^([01]\d|2[0-3]):[0-5]\d$/
export const validWeekday = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6

const INTERVALS = [1, 2, 3, 4, 6, 8, 12] as const
const FREQUENCIES = ["interval", "daily", "weekly", "monthly"] as const
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const validTime = (time: unknown): time is string => typeof time === "string" && VALID_TIME.test(time)
const uniqueSorted = <T extends number | string>(values: T[]): T[] =>
  [...new Set(values)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)

const timesOf = (schedule: Recurrence) => schedule.times ?? [schedule.time]
const daysOf = (schedule: Recurrence) => schedule.weekdays ?? [schedule.weekday ?? 0]

/** Validate values from IPC and persisted settings, and keep the legacy fields in sync. */
export function normalizeSchedule(input: Partial<Record<keyof ScheduleInput, unknown>>): ScheduleInput {
  const { tenantId, enabled, frequency, time, times, weekday, weekdays, intervalHours, monthDay, timeZone, blackout } = input
  if (typeof tenantId !== "string" || !tenantId || typeof enabled !== "boolean") throw new Error("Choose a tenant and whether the schedule is enabled.")
  const repeat = FREQUENCIES.find(value => value === frequency)
  if (!repeat) throw new Error("Choose how often to run backups.")
  if (!validTime(time)) throw new Error("Choose a time such as 02:00.")
  let selectedTimes: string[] | undefined
  if (times !== undefined) {
    if (repeat === "interval") throw new Error("Choose one starting time for the interval.")
    if (!Array.isArray(times) || !times.length) throw new Error("Choose at least one time.")
    if (times.length > 4) throw new Error("Choose up to 4 times.")
    if (!times.every(validTime)) throw new Error("Choose a time such as 02:00.")
    selectedTimes = uniqueSorted(times)
  }
  let selectedDays: number[] | undefined
  if (repeat === "weekly") {
    if (weekdays !== undefined) {
      if (!Array.isArray(weekdays) || !weekdays.length) throw new Error("Choose at least one day.")
      if (weekdays.length > 7 || !weekdays.every(validWeekday)) throw new Error("Choose valid days of the week.")
      selectedDays = uniqueSorted(weekdays)
    } else if (!validWeekday(weekday)) throw new Error("Choose a day of the week.")
  }
  const interval = INTERVALS.find(value => value === intervalHours)
  if (repeat === "interval" && interval === undefined) throw new Error("Choose an interval of 1, 2, 3, 4, 6, 8 or 12 hours.")
  const monthlyDay = typeof monthDay === "number" && Number.isInteger(monthDay) && (monthDay === -1 || (monthDay >= 1 && monthDay <= 28)) ? monthDay : undefined
  if (repeat === "monthly" && monthlyDay === undefined) throw new Error("Choose day 1 through 28 or the last day.")
  if (timeZone !== undefined) {
    try {
      if (typeof timeZone !== "string" || /^[+-]/.test(timeZone)) throw new Error()
      new Intl.DateTimeFormat("en", { timeZone })
    } catch {
      throw new Error("Choose a recognized time zone, such as Europe/Berlin.")
    }
  }
  let window: ScheduleInput["blackout"]
  if (blackout !== undefined) {
    const { start, end } = (blackout ?? {}) as { start?: unknown; end?: unknown }
    if (!validTime(start) || !validTime(end)) throw new Error("Choose a start and end time for the blackout.")
    if (start === end) throw new Error("Choose different blackout start and end times.")
    window = { start, end }
  }
  return {
    tenantId, enabled, frequency: repeat, time: selectedTimes?.[0] ?? time, times: selectedTimes,
    weekday: repeat === "weekly" ? selectedDays?.[0] ?? weekday as number : undefined,
    weekdays: selectedDays, intervalHours: repeat === "interval" ? interval : undefined,
    monthDay: repeat === "monthly" ? monthlyDay : undefined, timeZone: timeZone as string | undefined, blackout: window,
  }
}

export function sameRecurrence(a: Recurrence, b: Recurrence): boolean {
  return a.frequency === b.frequency && a.time === b.time && timesOf(a).join() === timesOf(b).join()
    && (a.frequency !== "weekly" || daysOf(a).join() === daysOf(b).join())
    && a.intervalHours === b.intervalHours && a.monthDay === b.monthDay && a.timeZone === b.timeZone
    && a.blackout?.start === b.blackout?.start && a.blackout?.end === b.blackout?.end
}

export function isCommunitySchedule(schedule: Recurrence): boolean {
  return schedule.frequency === "weekly" && timesOf(schedule).length === 1 && daysOf(schedule).length === 1
    && schedule.timeZone === undefined && schedule.blackout === undefined
}

export function effectiveSchedule(schedule: BackupSchedule): Recurrence {
  return schedule.fallbackWeekday === undefined ? schedule
    : { frequency: "weekly", weekday: schedule.fallbackWeekday, time: schedule.time }
}

function minutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
}

function calendar(timeZone?: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  })
  const wall = (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, Number(part.value)]))
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!)
  }
  const offset = (instant: number) => wall(instant) - instant
  return {
    day: (at: Date) => Math.floor(wall(at.getTime()) / DAY) * DAY,
    on(day: number) {
      const offsets = new Set([offset(day - DAY), offset(day), offset(day + DAY), offset(day + 2 * DAY)])
      return (minute: number, resolution: "first" | "last" | "shift" = "first") => {
        const target = day + minute * MINUTE
        const candidates = [...offsets].map(value => target - value).sort((a, b) => a - b)
        const matches = (candidate: number) => wall(candidate) === target
        const exact = resolution === "last" ? candidates.filter(matches).at(-1) : candidates.find(matches)
        if (exact !== undefined) return exact

        // Bracket a skipped wall time with the offsets on either side of the change.
        const later = candidates.find(candidate => wall(candidate) > target) ?? candidates.at(-1)!
        if (resolution === "shift") return later
        let low = candidates[0]!
        let high = later
        while (high - low > 1000) {
          const mid = Math.floor((low + high) / 2000) * 1000
          if (wall(mid) < target) low = mid
          else high = mid
        }
        return high
      }
    },
  }
}

function findSlot(schedule: Recurrence, at: Date, direction: -1 | 1): Date | null {
  if (!validTime(schedule.time) || !Number.isFinite(at.getTime())) return null
  const { frequency, intervalHours, monthDay, timeZone } = schedule
  const zone = calendar(timeZone)
  const day = zone.day(at)
  const step = (intervalHours ?? 24) * 60
  const times = frequency === "interval"
    ? Array.from({ length: 1440 / step }, (_, i) => minutes(schedule.time) % step + i * step)
    : timesOf(schedule).map(minutes)
  // Older single-time desktop schedules used Date.setHours, which shifted by the gap size.
  const legacyGap = !timeZone && !schedule.times && !schedule.weekdays && !schedule.blackout
    && (frequency === "daily" || frequency === "weekly")
  for (let distance = 0; distance <= 35; distance++) {
    const wallDay = day + direction * distance * DAY
    const date = new Date(wallDay)
    if (frequency === "weekly" && !daysOf(schedule).includes(date.getUTCDay())) continue
    if (frequency === "monthly") {
      const last = new Date(wallDay + DAY).getUTCDate() === 1
      if (monthDay === -1 ? !last : date.getUTCDate() !== monthDay) continue
    }
    const slot = zone.on(wallDay)
    const candidates = times.map(time => slot(time, legacyGap ? "shift" : "first")).filter(time => direction === 1 ? time > at.getTime() : time <= at.getTime())
    if (candidates.length) return new Date(direction === 1 ? Math.min(...candidates) : Math.max(...candidates))
  }
  return null
}

export const previousSlot = (schedule: Recurrence, at: Date): Date | null => findSlot(schedule, at, -1)
export const nextSlot = (schedule: Recurrence, after: Date): Date | null => findSlot(schedule, after, 1)

/** The first allowed start at or after at. */
export function blackoutEnd(schedule: Recurrence, at: Date): Date {
  const { blackout } = schedule
  if (!blackout) return at
  const zone = calendar(schedule.timeZone)
  const wraps = blackout.start > blackout.end
  let allowed = at
  // Recheck each end in case a clock change caused consecutive windows to touch or overlap.
  for (let distance = 0; distance < 7; distance++) {
    const day = zone.day(allowed)
    let endOfWindow = allowed.getTime()
    for (const startDay of wraps ? [day - DAY, day] : [day]) {
      const start = zone.on(startDay)(minutes(blackout.start))
      // Cover both occurrences of a repeated local blackout time.
      const end = zone.on(startDay + (wraps ? DAY : 0))(minutes(blackout.end), "last")
      if (allowed.getTime() >= start && allowed.getTime() < end) endOfWindow = Math.max(endOfWindow, end)
    }
    if (endOfWindow === allowed.getTime()) return allowed
    allowed = new Date(endOfWindow)
  }
  return allowed
}

export const inBlackout = (schedule: Recurrence, at: Date): boolean => blackoutEnd(schedule, at) > at

/** Future scheduled starts, coalescing slots deferred to the same blackout end. */
export function upcomingSlots(schedule: Recurrence, from: Date, count: number): Date[] {
  const runs: Date[] = []
  let after = from
  if (count > 0 && inBlackout(schedule, from)) {
    const pending = previousSlot(schedule, from)
    const deferred = pending && blackoutEnd(schedule, pending)
    if (deferred && deferred > from) {
      runs.push(deferred)
      after = deferred
    }
  }
  while (runs.length < count && runs.length < 400) {
    const slot = nextSlot(schedule, after)
    if (!slot) break
    after = blackoutEnd(schedule, slot)
    runs.push(after)
  }
  return runs
}

export function describeSchedule(schedule: Recurrence, formatTime = (time: string) => time): string {
  const zone = schedule.timeZone ? ` (${schedule.timeZone})` : ""
  if (schedule.frequency === "interval") return `Every ${schedule.intervalHours === 1 ? "hour" : `${schedule.intervalHours} hours`} from ${formatTime(schedule.time)}${zone}`
  const times = new Intl.ListFormat("en").format(timesOf(schedule).map(formatTime))
  switch (schedule.frequency) {
    case "daily": return `Daily at ${times}${zone}`
    case "monthly": return `Monthly on ${schedule.monthDay === -1 ? "the last day" : `day ${schedule.monthDay}`} at ${times}${zone}`
    case "weekly": {
      const days = daysOf(schedule).map(day => WEEKDAYS[day] ?? WEEKDAYS[0]!)
      const label = days.length === 1 ? `Weekly on ${days[0]}` : days.map(day => day.slice(0, 3)).join(", ")
      return `${label} at ${times}${zone}`
    }
  }
}
