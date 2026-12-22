import type { SecureStore } from "../storage/secure-store"
import { ADMIN_SESSION_MINUTES, type AppSignInState } from "../../shared/app-sign-in"
import { isGuid, normalizeGuid } from "../../shared/security"

const ENABLED = "auth.appSignIn."
const SESSION_MS = ADMIN_SESSION_MINUTES * 60_000
/** How often sign-ins are looked at. A sign-in may end this much after its time. */
export const SWEEP_MS = 30_000

export interface AppSignInHost {
  store: Pick<SecureStore, "get" | "set" | "delete" | "keys">
  /** The tenant's read-only identity is verified, unexpired and covered by the plan. */
  ready: (tenantId: string) => boolean
  /** The admin signed in to the tenant now, or null. */
  account: (tenantId: string) => { username: string } | null
  /** Ends the admin's sign-in and removes its tokens from this computer. */
  signOut: (tenantId: string) => Promise<void>
  changed?: (tenantId: string) => void
  now?: () => number
}

/**
 * Which tenants read with the app, and how long an admin's sign-in lasts in them.
 *
 * An admin signs in for a change. That sign-in ends ADMIN_SESSION_MINUTES after it was last used,
 * never while a change is running, and one left by a TenuVault that was closed ends at the next start.
 */
export class AppSignIn {
  private readonly lastUse = new Map<string, number>()
  private readonly running = new Map<string, number>()
  private readonly ending = new Set<string>()
  private readonly now: () => number

  constructor(private readonly host: AppSignInHost) {
    this.now = host.now ?? Date.now
  }

  enabled(tenantId: string): boolean {
    return isGuid(tenantId) && this.host.store.get(ENABLED + normalizeGuid(tenantId)) === "on"
  }

  /** Whether the tenant reads with the app now. An expired certificate or a lapsed plan hands reading back to the admin. */
  active(tenantId: string): boolean {
    return this.enabled(tenantId) && this.host.ready(normalizeGuid(tenantId))
  }

  changing(tenantId: string): boolean {
    return this.running.has(normalizeGuid(tenantId))
  }

  state(tenantId: string): AppSignInState {
    const tenant = normalizeGuid(tenantId)
    const account = this.host.account(tenant)
    const enabled = this.enabled(tenant)
    return {
      enabled,
      active: this.active(tenant),
      ready: this.host.ready(tenant),
      changing: this.changing(tenant),
      administrator: enabled && account ? { username: account.username, until: new Date(this.endsAt(tenant)).toISOString() } : null,
    }
  }

  /** Turns app sign-in on and ends the admin's sign-in if no change is running. */
  async enable(tenantId: string): Promise<void> {
    const tenant = normalizeGuid(tenantId)
    if (!this.host.ready(tenant)) throw new Error("Verify the Backup Reader for this tenant first.")
    this.host.store.set(ENABLED + tenant, "on")
    await this.end(tenant)
    this.host.changed?.(tenant)
  }

  disable(tenantId: string): void {
    const tenant = normalizeGuid(tenantId)
    this.host.store.delete(ENABLED + tenant)
    this.lastUse.delete(tenant)
    this.host.changed?.(tenant)
  }

  /** The admin's sign-in was used, which keeps it for the full time again. */
  used(tenantId: string): void {
    if (this.enabled(tenantId)) this.lastUse.set(normalizeGuid(tenantId), this.now())
  }

  /** Keeps the admin's sign-in while a change runs. Call the returned function once when it ended. */
  hold(tenantIds: readonly string[]): () => void {
    const tenants = [...new Set(tenantIds.map(normalizeGuid))]
    for (const tenant of tenants) {
      const count = this.running.get(tenant) ?? 0
      this.running.set(tenant, count + 1)
      if (count === 0) this.notifyChange(tenant)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const tenant of tenants) {
        const left = (this.running.get(tenant) ?? 1) - 1
        if (left > 0) this.running.set(tenant, left)
        else this.running.delete(tenant)
        this.used(tenant)
        if (left <= 0) this.notifyChange(tenant)
      }
    }
  }

  /** Ends the admin's sign-in now if no change is running. */
  async end(tenantId: string): Promise<void> {
    const tenant = normalizeGuid(tenantId)
    // Releasing the last hold restarts the sign-in timeout.
    if (this.changing(tenant)) return
    this.lastUse.delete(tenant)
    if (this.ending.has(tenant) || !this.host.account(tenant)) return
    this.ending.add(tenant)
    try { await this.host.signOut(tenant) } finally { this.ending.delete(tenant) }
    this.host.changed?.(tenant)
  }

  /** At the start, no change is running, so every sign-in that is left has outlived its TenuVault. */
  async start(): Promise<void> {
    for (const tenant of this.tenants()) await this.end(tenant).catch(() => console.warn("[app sign-in] An administrator sign-in could not be ended."))
  }

  /** Ends the sign-ins whose time is up. A sign-in seen for the first time starts its time now. */
  async sweep(): Promise<void> {
    for (const tenant of this.tenants()) {
      if (!this.host.account(tenant)) { this.lastUse.delete(tenant); continue }
      if (!this.lastUse.has(tenant)) { this.used(tenant); continue }
      if (this.running.has(tenant) || this.now() < this.endsAt(tenant)) continue
      await this.end(tenant).catch(() => console.warn("[app sign-in] An administrator sign-in could not be ended."))
    }
  }

  /** Tells the window that a change started or ended. A failure must neither keep a hold nor fail the change. */
  private notifyChange(tenant: string): void {
    if (!this.enabled(tenant) || !this.host.account(tenant)) return
    try { this.host.changed?.(tenant) } catch { console.warn("[app sign-in] The window could not be told about a running change.") }
  }

  private endsAt(tenant: string): number {
    return (this.lastUse.get(tenant) ?? this.now()) + SESSION_MS
  }

  private tenants(): string[] {
    return this.host.store.keys().flatMap(key => key.startsWith(ENABLED) && this.enabled(key.slice(ENABLED.length)) ? [key.slice(ENABLED.length)] : [])
  }
}
