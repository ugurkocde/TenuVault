import { uiText } from "@desktop/lib/i18n"
import type { RetentionTiers } from "../../shared/backup-retention"

/** The whole retention rule in one sentence, or null while no monthly or yearly copies are kept. */
export function retentionTierSummary(retentionDays: number, { retentionMonths = 0, retentionYears = 0 }: RetentionTiers): string | null {
  if (retentionDays <= 0 || (!retentionMonths && !retentionYears)) return null
  const days = uiText("settings.countDays", { count: retentionDays })
  const months = uiText("settings.countMonths", { count: retentionMonths })
  const years = uiText("settings.countYears", { count: retentionYears })
  if (!retentionYears) return uiText("settings.allBackupsForDaysThenMonths", { days, months })
  if (!retentionMonths) return uiText("settings.allBackupsForDaysThenYears", { days, years })
  return uiText("settings.allBackupsForDaysThenMonthsAndYears", { days, months, years })
}
