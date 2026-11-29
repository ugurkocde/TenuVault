import { PublicClientApplication } from "@azure/msal-node"
import { fetchNetworkClient } from "./network-client"
import { loopbackSignIn } from "./loopback-sign-in"
import { ERROR_PAGE, page, SIGN_IN_TIMEOUT_MS } from "./msal"
import { setupSignInError } from "./app-registration-setup"
import { isGuid, isMicrosoftLoginUrl } from "../../shared/security"
import { SETUP_HELPER_CLIENT_ID } from "../../shared/tenant-connection"
import { RegistrationAdditions, sameAdditionConnection, type AdditionConnection } from "./registration-additions"
import type { PermissionAdditionPreview, PermissionAdditionResult } from "../../shared/registration-additions"
import { grantedPermissions } from "../../shared/services/token"

export function permissionAdditionScopes(result: { accessToken: string }): string[] {
  const granted = grantedPermissions(result.accessToken)
  if (granted?.kind !== "delegated") throw new Error("Sign in with a delegated Graph account whose permissions can be read before adding permissions.")
  return [...granted.permissions]
}

/** A fresh token that does not list approved scopes yet. Microsoft Entra can take a while to apply a consent change. */
export class PermissionsNotActiveError extends Error {
  constructor(readonly missing: string[]) { super(`The refreshed token still lacks ${missing.join(", ")}.`) }
}

export function verifyPermissionAdditionToken(result: { accessToken: string }, approved: readonly string[]): void {
  const scopes = new Set(permissionAdditionScopes(result).map(name => name.toLowerCase()))
  const missing = approved.filter(name => !scopes.has(name.toLowerCase()))
  if (missing.length) throw new PermissionsNotActiveError(missing)
}

/** Waits between fresh token requests after both writes succeeded: about a minute in total. */
export const VERIFY_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 15_000, 15_000] as const
export const VERIFY_WINDOW_MS = 60_000
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function notActiveResult(result: PermissionAdditionResult, missing: string[]): PermissionAdditionResult {
  return { ...result, state: "partial", notActive: missing, message: `Both changes were saved: the approved permissions are declared and consented. Microsoft may still be applying the change, because a new sign-in token does not include ${missing.join(", ")} yet. Nothing failed. Wait a minute, then select Check again.` }
}

/** Setup-only consent is never persisted in the tenant's normal MSAL cache. */
export async function signInForPermissionAddition(connection: AdditionConnection, request: typeof fetch, openBrowser: (url: string) => Promise<void>, signal: AbortSignal): Promise<string> {
  const app = new PublicClientApplication({ auth: { clientId: SETUP_HELPER_CLIENT_ID, authority: `https://login.microsoftonline.com/${connection.tenantId}` }, system: { networkClient: fetchNetworkClient(request) } })
  try {
    const result = await loopbackSignIn({ app, scopes: ["https://graph.microsoft.com/Application.ReadWrite.All", "https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All"], loginHint: connection.username, signal,
      openBrowser: url => { if (!isMicrosoftLoginUrl(url)) throw new Error("Microsoft returned an unexpected sign-in address."); return openBrowser(url) },
      successPage: page("Go back to TenuVault", "Review the permission changes in TenuVault. You can close this tab."), errorPage: ERROR_PAGE,
    })
    signal.throwIfAborted()
    if (!result.accessToken || result.account?.tenantId.toLowerCase() !== connection.tenantId.toLowerCase() || result.account?.username.toLowerCase() !== connection.username.toLowerCase() || result.account?.homeAccountId !== connection.homeAccountId) throw new Error("Sign in with the same tenant and account that is connected in TenuVault. Nothing was changed.")
    return result.accessToken
  } catch (error) { throw setupSignInError(error) }
  finally { await app.clearCache() }
}

interface Host {
  fetch: typeof fetch
  /** `restoring` is true when the request comes from a restore, which may also add restore permissions. */
  connection: (tenantId: string, restoring: boolean) => Promise<AdditionConnection>
  signIn: (connection: AdditionConnection, signal: AbortSignal) => Promise<string>
  /** Requests a new token without the cache and throws {@link PermissionsNotActiveError} while approved scopes are missing. Never writes. */
  refresh: (connection: AdditionConnection, approved: readonly string[]) => Promise<void>
  /** Called once when verification starts waiting for Microsoft to apply the change. */
  waiting?: (tenantId: string) => void
}

/** One short-lived preview at a time. Its token and approved difference stay in the main process. */
export class AddPermissionsFlow {
  private pending?: { tenantId: string; controller: AbortController }
  private session?: { run: RegistrationAdditions; connection: AdditionConnection; restoring: boolean; expires: ReturnType<typeof setTimeout> }
  private applying = false
  /** A change whose writes succeeded but whose scopes were not in a fresh token yet. Check again only reads. */
  private unverified?: { connection: AdditionConnection; restoring: boolean; approved: string[]; result: PermissionAdditionResult; expires: ReturnType<typeof setTimeout> }
  constructor(private host: Host) {}
  cancel(tenantId: string): void {
    if (this.applying) return
    if (this.pending?.tenantId.toLowerCase() === tenantId.toLowerCase()) this.pending.controller.abort()
    if (this.session?.connection.tenantId.toLowerCase() === tenantId.toLowerCase()) { clearTimeout(this.session.expires); this.session = undefined }
    if (this.unverified?.connection.tenantId.toLowerCase() === tenantId.toLowerCase()) { clearTimeout(this.unverified.expires); this.unverified = undefined }
  }
  async preview(tenantId: unknown, names: unknown, restoring = false): Promise<PermissionAdditionPreview> {
    if (!isGuid(tenantId) || !Array.isArray(names) || !names.length || names.some(n => typeof n !== "string")) throw new Error("Choose a connected tenant and its missing permissions.")
    if (this.pending || this.applying) throw new Error("A permission change is already running.")
    if (this.session) this.cancel(this.session.connection.tenantId)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), SIGN_IN_TIMEOUT_MS)
    this.pending = { tenantId, controller }
    try {
      const connection = await this.host.connection(tenantId, restoring)
      if (names.some(n => !connection.allowed.includes(n))) throw new Error("Choose permissions from the current services and access levels.")
      const token = await this.host.signIn(connection, controller.signal)
      controller.signal.throwIfAborted()
      const run = await RegistrationAdditions.prepare({ fetch: this.host.fetch, token, connection, additions: names })
      controller.signal.throwIfAborted()
      if (!sameAdditionConnection(connection, await this.host.connection(tenantId, restoring))) throw new Error("The connection or service choice changed. Start a new preview. Nothing was changed.")
      const expires = setTimeout(() => { this.session = undefined }, 10 * 60_000)
      expires.unref()
      this.session = { run, connection, restoring, expires }
      return run.preview
    } finally { clearTimeout(timer); this.pending = undefined }
  }
  async confirm(tenantId: unknown, id: unknown): Promise<PermissionAdditionResult> {
    const session = this.session
    if (!session || typeof tenantId !== "string" || session.connection.tenantId.toLowerCase() !== tenantId.toLowerCase() || session.run.preview.id !== id || this.applying) throw new Error("The permission preview expired or changed. Start a new preview.")
    this.session = undefined
    clearTimeout(session.expires)
    if (this.unverified) { clearTimeout(this.unverified.expires); this.unverified = undefined }
    this.applying = true
    const assertConnection = this.connectionCheck(session.connection, session.restoring)
    try {
      await assertConnection()
      const result = await session.run.apply(assertConnection)
      const approved = [...new Set([...session.run.preview.declare, ...session.run.preview.consent])]
      if (result.state === "complete") {
        // Both writes succeeded and were read back. Only the new token can lag behind, so wait for Microsoft before deciding.
        const missing = await this.verify(session.connection, approved, assertConnection, true)
        if (!missing) return result
        if (typeof missing === "string") return { ...result, state: "partial", message: `${result.message} ${missing}` }
        const expires = setTimeout(() => { this.unverified = undefined }, 10 * 60_000)
        expires.unref()
        const pending = notActiveResult(result, missing)
        this.unverified = { connection: session.connection, restoring: session.restoring, approved, result, expires }
        return pending
      }
      if (result.declared.length || result.consented.length || result.state !== "changed") {
        const issue = await this.verify(session.connection, approved, assertConnection, false)
        if (issue) { result.state = "partial"; result.message += ` ${typeof issue === "string" ? issue : refreshIssue(new PermissionsNotActiveError(issue))}` }
      }
      return result
    } finally { this.applying = false }
  }
  /** Check again after a change Microsoft had not applied yet: one fresh token request, no writes. */
  async recheck(tenantId: unknown): Promise<PermissionAdditionResult> {
    const pending = this.unverified
    if (!pending || typeof tenantId !== "string" || pending.connection.tenantId.toLowerCase() !== tenantId.toLowerCase() || this.applying) throw new Error("This permission result expired. Select Check again on the page to see current access.")
    this.applying = true
    try {
      const missing = await this.verify(pending.connection, pending.approved, this.connectionCheck(pending.connection, pending.restoring), false)
      if (!missing) { clearTimeout(pending.expires); if (this.unverified === pending) this.unverified = undefined; return pending.result }
      if (typeof missing === "string") return { ...pending.result, state: "partial", notActive: pending.approved, message: `Both changes were saved. ${missing}` }
      return notActiveResult(pending.result, missing)
    } finally { this.applying = false }
  }
  private connectionCheck(connection: AdditionConnection, restoring: boolean) {
    return async () => {
      if (!sameAdditionConnection(connection, await this.host.connection(connection.tenantId, restoring))) throw new Error("The connection or service choice changed. Start a new preview.")
    }
  }
  /**
   * Requests fresh tokens until the approved scopes appear. Returns nothing when verified, the scopes still missing
   * after the window, or a message for any other failure, which is never retried.
   */
  private async verify(connection: AdditionConnection, approved: readonly string[], assertConnection: () => Promise<void>, retry: boolean): Promise<string[] | string | undefined> {
    const started = Date.now()
    for (let attempt = 0; ; attempt++) {
      try { await assertConnection(); await this.host.refresh(connection, approved); return undefined }
      catch (error) {
        if (!(error instanceof PermissionsNotActiveError)) return refreshIssue(error)
        const delay = VERIFY_RETRY_DELAYS_MS[attempt]
        if (!retry || delay === undefined || Date.now() - started + delay > VERIFY_WINDOW_MS) return error.missing
        if (attempt === 0) this.host.waiting?.(connection.tenantId)
        await sleep(delay)
      }
    }
  }
}

function refreshIssue(error: unknown): string {
  return `The tenant token refresh or health check did not complete: ${error instanceof Error ? error.message : String(error)} Select Check again, or sign in again, to verify access.`
}
