import { describe, expect, it } from "vitest"
import { editScheduleTimes, MONDAY_FIRST, requiresScheduleUpgrade, scheduleDraft, scheduleTimeZones, toggleScheduleWeekday, validateScheduleDraft } from "../src/renderer/lib/schedule-draft"

const weekly = { ...scheduleDraft("contoso", "weekly"), enabled: true }

describe("schedule editor drafts", () => {
  it("keeps legacy single-value recurrences and strips fields from the other frequencies", () => {
    expect(validateScheduleDraft(weekly).schedule).toMatchObject({ time: "02:00", weekday: 0, times: undefined, weekdays: undefined })
    expect(validateScheduleDraft({ ...weekly, frequency: "interval", intervalHours: 6, times: ["02:00", "14:00"], weekdays: [1, 3], monthDay: -1 }).schedule)
      .toMatchObject({ intervalHours: 6, times: undefined, weekdays: undefined, weekday: undefined, monthDay: undefined })
    expect(validateScheduleDraft({ ...weekly, frequency: "monthly", monthDay: -1 }).schedule).toMatchObject({ frequency: "monthly", monthDay: -1 })
  })

  it("keeps one weekday selected, displays Sunday last and stores it as zero", () => {
    expect(MONDAY_FIRST).toEqual([1, 2, 3, 4, 5, 6, 0])
    expect(toggleScheduleWeekday(weekly, 0)).toEqual({ weekday: 0, weekdays: undefined })
    const changes = toggleScheduleWeekday(weekly, 1)
    expect(changes.weekdays).toEqual([1, 0])
    expect(validateScheduleDraft({ ...weekly, ...changes }).schedule?.weekdays).toEqual([0, 1])
  })

  it("keeps time inputs in edit order, limits them to four and sorts the saved values", () => {
    const later = { ...weekly, time: "14:00" }
    const two = { ...later, ...editScheduleTimes(later, 1, "02:00") }
    expect(two.times).toEqual(["14:00", "02:00"])
    expect(validateScheduleDraft(two).schedule).toMatchObject({ time: "02:00", times: ["02:00", "14:00"] })
    expect(editScheduleTimes(two, 1).times).toEqual(["14:00"])
    expect(editScheduleTimes(two, 0).times).toEqual(two.times)
    expect(editScheduleTimes(two, 4, "01:00").times).toEqual(two.times)
  })

  it("reports invalid time and blackout values as inline messages", () => {
    expect(validateScheduleDraft({ ...weekly, time: "" })).toEqual({ schedule: null, error: "Choose a time such as 02:00." })
    expect(validateScheduleDraft({ ...weekly, blackout: { start: "23:00", end: "23:00" } }).error).toBe("Choose different blackout start and end times.")
  })

  it("gates every advanced option only when an enabled Community schedule is saved", () => {
    expect(requiresScheduleUpgrade("community", weekly)).toBe(false)
    for (const schedule of [
      { ...weekly, frequency: "daily" as const }, { ...weekly, times: ["02:00", "14:00"] },
      { ...weekly, weekdays: [1, 3] }, { ...weekly, timeZone: "UTC" },
      { ...weekly, blackout: { start: "23:00", end: "06:00" } },
    ]) {
      expect(requiresScheduleUpgrade("community", schedule)).toBe(true)
      expect(requiresScheduleUpgrade("community", { ...schedule, enabled: false })).toBe(false)
      for (const plan of ["pro", "msp", null] as const) expect(requiresScheduleUpgrade(plan, schedule)).toBe(false)
    }
  })

  it("sorts and filters zones while retaining the current choice", () => {
    const zones = scheduleTimeZones("Europe/Berlin", " AMERICA/ ")
    expect(zones).toContain("Europe/Berlin")
    expect(zones).toContain("America/New_York")
    expect(zones).not.toContain("UTC")
    expect(zones).toEqual([...zones].sort())
    expect(scheduleTimeZones()).toContain("UTC")
  })
})
