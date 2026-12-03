import { describe, expect, it, vi } from "vitest"
import { BackupScheduler } from "../src/main/backup/scheduler"
import { prepareScheduleInput } from "../src/main/backup/schedule-input"
import type { ScheduleInput } from "../src/shared/ipc"
import { PlanRequired, type Plan } from "../src/shared/plans"
import { blackoutEnd, describeSchedule, inBlackout, nextSlot, previousSlot, upcomingSlots } from "../src/shared/schedule-slots"
import { memoryStore } from "./helpers"

const daily = { tenantId: "test-tenant", enabled: true, frequency: "daily", time: "02:00", timeZone: "UTC" } satisfies ScheduleInput
const date = (value: string) => new Date(value)
const iso = (value: Date | null) => value?.toISOString()

describe("flexible slots", () => {
  it("finds daily slots inclusively backwards and strictly forwards", () => {
    const schedule = { ...daily, times: ["02:00", "14:00", "21:30"] }
    const at = date("2026-03-19T14:00Z")
    expect(iso(previousSlot(schedule, at))).toBe("2026-03-19T14:00:00.000Z")
    expect(iso(nextSlot(schedule, at))).toBe("2026-03-19T21:30:00.000Z")
  })

  it("combines several weekdays and times", () => {
    const weekly = { ...daily, frequency: "weekly", times: ["02:00", "14:00"], weekdays: [1, 3, 5] } as const
    const schedule = { ...weekly, times: [...weekly.times], weekdays: [...weekly.weekdays] }
    expect(upcomingSlots(schedule, date("2026-03-20T14:00Z"), 3).map(iso)).toEqual([
      "2026-03-23T02:00:00.000Z", "2026-03-23T14:00:00.000Z", "2026-03-25T02:00:00.000Z",
    ])
    expect(describeSchedule(schedule)).toBe("Mon, Wed, Fri at 02:00 and 14:00 (UTC)")
  })

  it.each([[-1, "2024-02-29", "2024-03-31"], [28, "2024-02-28", "2024-03-28"]])("finds monthly day %s around February", (monthDay, feb, mar) => {
    const schedule = { ...daily, frequency: "monthly" as const, monthDay }
    expect(iso(previousSlot(schedule, date("2024-03-01T00:00Z")))).toBe(`${feb}T02:00:00.000Z`)
    expect(iso(nextSlot(schedule, date("2024-03-01T00:00Z")))).toBe(`${mar}T02:00:00.000Z`)
  })

  it("uses the same interval grid before and after the daily anchor", () => {
    const schedule = { ...daily, frequency: "interval" as const, intervalHours: 6 as const, time: "20:15" }
    expect(upcomingSlots(schedule, date("2026-03-19T20:15Z"), 3).map(iso)).toEqual([
      "2026-03-20T02:15:00.000Z", "2026-03-20T08:15:00.000Z", "2026-03-20T14:15:00.000Z",
    ])
  })

  it.each([
    ["Europe/Berlin", "2026-03-29T00:00Z", "2026-03-29T01:00:00.000Z", "2026-10-25T00:00Z", "2026-10-25T00:30:00.000Z", "02:30"],
    ["America/New_York", "2026-03-08T06:00Z", "2026-03-08T07:00:00.000Z", "2026-11-01T04:00Z", "2026-11-01T05:30:00.000Z", "01:30"],
  ])("resolves gaps and repeated times in %s", (timeZone, spring, gapEnd, autumn, first, repeated) => {
    expect(iso(nextSlot({ ...daily, time: "02:30", timeZone }, date(spring)))).toBe(gapEnd)
    const schedule = { ...daily, time: repeated, timeZone }
    expect(iso(nextSlot(schedule, date(autumn)))).toBe(first)
    const second = new Date(date(first).getTime() + 3600_000)
    expect(iso(previousSlot(schedule, second))).toBe(first)
    expect(nextSlot(schedule, date(first))!.getTime()).toBeGreaterThan(second.getTime())
  })

  it("keeps a blackout closed through the repeated hour", () => {
    const schedule = { ...daily, timeZone: "Europe/Berlin", blackout: { start: "02:15", end: "02:45" } }
    expect(iso(blackoutEnd(schedule, date("2026-10-25T00:30Z")))).toBe("2026-10-25T01:45:00.000Z")
    expect(inBlackout(schedule, date("2026-10-25T01:30Z"))).toBe(true)
  })

  it("defers through overlapping windows at the Berlin fall-back", () => {
    const schedule = { ...daily, timeZone: "Europe/Berlin", blackout: { start: "02:45", end: "02:15" } }
    const end = blackoutEnd(schedule, date("2026-10-25T01:00Z"))
    expect(iso(end)).toBe("2026-10-26T01:15:00.000Z")
    expect(inBlackout(schedule, end)).toBe(false)
  })

  it("defers starts and coalesces slots in a wrap-around blackout", () => {
    const schedule = { ...daily, times: ["02:00", "05:00", "08:00", "23:00"], blackout: { start: "22:00", end: "06:00" } }
    expect(inBlackout(schedule, date("2026-03-19T22:00Z"))).toBe(true)
    expect(inBlackout(schedule, date("2026-03-20T06:00Z"))).toBe(false)
    expect(iso(blackoutEnd(schedule, date("2026-03-19T23:00Z")))).toBe("2026-03-20T06:00:00.000Z")
    for (const from of ["2026-03-19T21:00Z", "2026-03-20T05:30Z"]) {
      expect(upcomingSlots(schedule, date(from), 2).map(iso)).toEqual([
        "2026-03-20T06:00:00.000Z", "2026-03-20T08:00:00.000Z",
      ])
    }
  })
})

describe("flexible scheduler inputs", () => {
  it("normalizes the legacy fields and validates flexible settings", () => {
    const scheduler = new BackupScheduler(memoryStore(), async () => ({ status: "Completed", message: "" }))
    expect(scheduler.set({ ...daily, frequency: "weekly", times: ["14:00", "02:00", "14:00"], weekdays: [5, 1, 5] })).toMatchObject({
      time: "02:00", times: ["02:00", "14:00"], weekday: 1, weekdays: [1, 5],
    })
    expect(() => scheduler.set({ ...daily, frequency: "weekly", weekdays: [] })).toThrow("Choose at least one day.")
    expect(() => scheduler.set({ ...daily, times: ["01:00", "02:00", "03:00", "04:00", "05:00"] })).toThrow("Choose up to 4 times.")
    expect(() => scheduler.set({ ...daily, timeZone: "Invalid/Zone" })).toThrow("recognized time zone")
  })

  it("keeps a legacy weekly record usable", () => {
    const store = memoryStore()
    const { timeZone: _timeZone, ...legacy } = { ...daily, frequency: "weekly", weekday: 1, since: "2026-03-15T00:00Z" }
    store.set("backup.schedules", JSON.stringify({ [legacy.tenantId]: legacy }))
    const scheduler = new BackupScheduler(store, async () => ({ status: "Completed", message: "" }), undefined, () => new Date(2026, 2, 20, 0))
    expect(scheduler.list()[0]).toMatchObject({ frequency: "weekly", weekday: 1, nextRunAt: new Date(2026, 2, 20, 0).toISOString() })
  })

  it("preserves a flexible schedule through Community fallback and reactivation", () => {
    let plan: Plan = "pro"
    const notice = vi.fn()
    const now = new Date(2026, 2, 17, 1)
    const scheduler = new BackupScheduler(memoryStore(), async () => ({ status: "Completed", message: "" }), undefined,
      () => now, () => ({ plan, azure: false }), undefined, notice)
    const schedule = { ...daily, frequency: "monthly" as const, monthDay: -1, times: ["02:00", "14:00"], blackout: { start: "01:00", end: "06:00" } }
    expect(() => prepareScheduleInput(schedule, "community")).toThrow(PlanRequired)
    scheduler.set(schedule)
    plan = "community"
    const current = scheduler.list()[0]!
    expect(current).toMatchObject({ ...schedule, fallbackWeekday: now.getDay(), nextRunAt: new Date(2026, 2, 17, 2).toISOString() })
    expect(() => prepareScheduleInput(schedule, plan, current)).not.toThrow()
    expect(() => prepareScheduleInput({ ...schedule, monthDay: 15 }, plan, current)).toThrow(PlanRequired)
    expect(prepareScheduleInput({ ...daily, enabled: false }, plan, current)).toMatchObject({ ...schedule, enabled: false })
    expect(notice).toHaveBeenCalledOnce()
    plan = "pro"
    expect(scheduler.list()[0]).toMatchObject({ ...schedule, fallbackWeekday: undefined, nextRunAt: "2026-03-31T06:00:00.000Z" })
  })

  it.each([["21:55", true], ["23:00", false]])("waits at a blackout for slot %s", async (time, retries) => {
    let now = date("2026-03-19T21:00Z")
    const run = vi.fn(async () => ({ status: "Failed" as const, message: "Failed" }))
    const scheduler = new BackupScheduler(memoryStore(), run, undefined, () => now)
    scheduler.set({ ...daily, time, blackout: { start: "22:00", end: "06:00" } })
    if (retries) {
      now = date(`2026-03-19T${time}Z`)
      await scheduler.tick()
    }
    now = date("2026-03-20T00:00Z")
    expect(scheduler.list()[0]?.nextRunAt).toBe("2026-03-20T06:00:00.000Z")
    await scheduler.tick()
    expect(run).toHaveBeenCalledTimes(retries ? 1 : 0)
    now = date("2026-03-20T06:00Z")
    await scheduler.tick()
    expect(run).toHaveBeenLastCalledWith(daily.tenantId, retries, `2026-03-19T${time}:00.000Z`)
    expect(run).toHaveBeenCalledTimes(retries ? 2 : 1)
  })
})
