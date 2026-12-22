import { say, sayLocale } from "../../shared/localize"
import { trialEndDay } from "../../shared/trial-notices"
import { Notification, type BrowserWindow } from "electron"

export function runTrialNotificationCheck(check: () => void): void {
  try { check() } catch (error) { console.warn("[license] Trial notification check failed:", error) }
}

type TrialEnd = "ended" | ReturnType<typeof trialEndDay>

function proTitle(when: TrialEnd, date: string): string {
  if (when === "ended") return say("Your Pro trial ended")
  if (when === "today") return say("Your Pro trial ends today")
  return when === "tomorrow" ? say("Your Pro trial ends tomorrow") : say("Your Pro trial ends on {{date}}", { date })
}

function mspTitle(when: TrialEnd, date: string): string {
  if (when === "ended") return say("Your trial ended")
  if (when === "today") return say("Your trial ends today")
  return when === "tomorrow" ? say("Your trial ends tomorrow") : say("Your trial ends on {{date}}", { date })
}

function proStatus(when: TrialEnd, name: string, date: string): string {
  if (when === "ended") return say("Your Pro trial for {{name}} ended on {{date}}.", { name, date })
  if (when === "today") return say("Your Pro trial for {{name}} ends today.", { name })
  return when === "tomorrow" ? say("Your Pro trial for {{name}} ends tomorrow.", { name }) : say("Your Pro trial for {{name}} ends on {{date}}.", { name, date })
}

function mspStatus(when: TrialEnd, name: string, date: string): string {
  if (when === "ended") return say("Your trial for {{name}} ended on {{date}}.", { name, date })
  if (when === "today") return say("Your trial for {{name}} ends today.", { name })
  return when === "tomorrow" ? say("Your trial for {{name}} ends tomorrow.", { name }) : say("Your trial for {{name}} ends on {{date}}.", { name, date })
}

function nextSteps(plan: "pro" | "msp", canExtend: boolean): string {
  if (plan === "msp") return canExtend ? say("Open TenuVault to get Pro or MSP, extend the trial or ask for an invoice.") : say("Open TenuVault to get Pro or MSP or ask for an invoice.")
  return canExtend ? say("Open TenuVault to get Pro, extend the trial or ask for an invoice.") : say("Open TenuVault to get Pro or ask for an invoice.")
}

export function notifyTenantTrial(name: string, ended: boolean, openWindow: () => BrowserWindow | null, end = Date.now() + 86400_000, canExtend = true, plan: "pro" | "msp" = "pro"): boolean {
  if (!Notification.isSupported()) return false
  const date = new Date(end).toLocaleDateString(sayLocale("") || undefined, { year: "numeric", month: "short", day: "numeric" })
  const when = ended ? "ended" : trialEndDay(end)
  const notification = new Notification({
    title: plan === "msp" ? mspTitle(when, date) : proTitle(when, date),
    body: `${plan === "msp" ? mspStatus(when, name, date) : proStatus(when, name, date)} ${nextSteps(plan, canExtend)}`,
  })
  notification.on("click", () => {
    const window = openWindow()
    if (!window) return
    const navigate = () => {
      if (window.isDestroyed()) return
      void window.webContents.executeJavaScript('location.hash = "/license"').catch((error: unknown) => console.warn(String(error)))
    }
    if (window.webContents.isLoadingMainFrame()) window.webContents.once("did-finish-load", navigate)
    else navigate()
  })
  notification.show()
  return true
}
