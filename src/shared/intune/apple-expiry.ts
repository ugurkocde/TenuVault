import type { Item, Json } from "./registry"

/** Days before expiry from which an Apple item counts as expiring soon. */
const EXPIRY_WARNING_DAYS = 30

type ExpiryState = { state: "expired" | "expiring" | "valid"; expiresAt: string; days: number } | { state: "unknown" }

const DAY = 24 * 60 * 60 * 1000

/** Whether a date has passed or is close, from an ISO date Microsoft Graph returns. */
export function expiryState(value: Json | undefined, now: Date = new Date()): ExpiryState {
  if (typeof value !== "string" || !value || value.startsWith("0001-01-01")) return { state: "unknown" }
  const at = Date.parse(value)
  if (Number.isNaN(at)) return { state: "unknown" }
  const days = Math.floor((at - now.getTime()) / DAY)
  return { state: at <= now.getTime() ? "expired" : days < EXPIRY_WARNING_DAYS ? "expiring" : "valid", expiresAt: new Date(at).toISOString(), days }
}

const shortDate = (iso: string) => iso.slice(0, 10)

/** One sentence on the expiry of an Apple item, or undefined when it is valid or unknown. */
function expiryText(what: string, snapshot: Item, now: Date = new Date()): string | undefined {
  const expiry = expiryState(snapshot.expirationDateTime, now)
  if (expiry.state === "expired") return `${what} expired on ${shortDate(expiry.expiresAt)}.`
  if (expiry.state === "expiring") return `${what} expires on ${shortDate(expiry.expiresAt)}, in ${Math.max(expiry.days, 0)} ${expiry.days === 1 ? "day" : "days"}.`
  return undefined
}

/** Shown before an iOS app provisioning profile is restored. */
export function provisioningProfileWarning(snapshot: Item, now: Date = new Date()): string | undefined {
  const text = expiryText("This provisioning profile", snapshot, now)
  return text && `${text} Apps signed with it stop opening once it has expired; upload a renewed profile in Intune.`
}
