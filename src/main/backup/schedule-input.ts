import type { BackupSchedule, ScheduleInput } from "../../shared/ipc"
import { PlanRequired, type Plan } from "../../shared/plans"
import { isCommunitySchedule, normalizeSchedule, sameRecurrence } from "../../shared/schedule-slots"

/** Pausing keeps the saved configuration, even after a plan downgrade. */
export function prepareScheduleInput(input: ScheduleInput, plan: Plan | null, current?: BackupSchedule): ScheduleInput {
  if (!input.enabled && current) return { ...normalizeSchedule(current), enabled: false }
  const schedule = normalizeSchedule(input)
  if (plan === "community" && !isCommunitySchedule(schedule) && !(current && sameRecurrence(current, schedule))) {
    throw new PlanRequired("dailySchedule")
  }
  return input
}
