import { LICENSE_INSTALL_LIMIT, ORGANIZATION_LICENSE_MESSAGE, TRIAL_USED_MESSAGE } from "./constants"

export function trialName(plan: string | null | undefined, sentenceStart = false): string {
  return plan === "msp" ? (sentenceStart ? "Trial" : "trial") : "Pro trial"
}

export function trialKeyRefusalText(message: string): string {
  return message.replace(TRIAL_USED_MESSAGE, "This tenant already had a Pro trial.")
}

export function trialEndDay(end: number, now = Date.now()): "today" | "tomorrow" | "later" {
  const date = new Date(end)
  const today = new Date(now)
  const startOf = (offset: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset)
  if (date >= startOf(0) && date < startOf(1)) return "today"
  return date >= startOf(1) && date < startOf(2) ? "tomorrow" : "later"
}

export function trialEndWhen(end: number, now = Date.now()): string {
  const day = trialEndDay(end, now)
  return day === "later" ? `on ${new Date(end).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}` : day
}

type LicenseNotice = { trialRefusal?: string; message?: string | null }

export function installationLimit(tenant?: LicenseNotice): boolean {
  return tenant?.message === LICENSE_INSTALL_LIMIT
}

export function organizationLicenseRefusal(tenant?: LicenseNotice): boolean {
  return installationLimit(tenant) || tenant?.trialRefusal === ORGANIZATION_LICENSE_MESSAGE
}
