import { tenantWriteTargets } from "./tenant-writes"

/**
 * App sign-in: a tenant reads with its Backup Reader, a read-only app identity, instead of an
 * admin's session. An admin signs in only to change something, and that sign-in ends by itself.
 */

/** How long an admin's sign-in stays on this computer after its last use while app sign-in is on. */
export const ADMIN_SESSION_MINUTES = 15

/** Which credential the read-only identity proves itself with. */
export type ReaderCredentialKind = "generated" | "windowsStore" | "managedIdentity"

export type WindowsCertificateStore = "CurrentUser" | "LocalMachine"

/** A certificate in a Windows certificate store that can sign for an app. Its private key never leaves Windows. */
export interface WindowsCertificate {
  store: WindowsCertificateStore
  /** SHA-1 thumbprint, the value Windows and Entra ID show. */
  thumbprint: string
  thumbprintSha256: string
  subject: string
  issuer: string
  notBefore: string
  notAfter: string
  certificatePem: string
  /** The key provider, such as Microsoft Platform Crypto Provider for a key in the TPM. */
  provider: string
  /** The key is held by the TPM. */
  hardware: boolean
}

export type ReaderCredentialChoice =
  | { kind: "generated" }
  | { kind: "windowsStore"; store: WindowsCertificateStore; thumbprintSha256: string }
  /** The computer's own identity, or the user-assigned one with this client ID. */
  | { kind: "managedIdentity"; clientId?: string }

export interface AppSignInState {
  /** The admin turned app sign-in on for the tenant. */
  enabled: boolean
  /** On, and the read-only identity can be used now. Off while its certificate has expired or the plan lacks it. */
  active: boolean
  /** The Backup Reader is verified and the plan includes it, so app sign-in can be turned on. */
  ready: boolean
  /** A change is running with the administrator's sign-in, so it cannot be ended now. */
  changing: boolean
  /** The admin signed in for a change, and when that sign-in ends. */
  administrator: { username: string; until: string } | null
}

export const APP_SIGN_IN_NAME = "App sign-in (read-only)"

export const ADMINISTRATOR_NEEDED = `This needs an administrator. Sign in to continue. TenuVault signs you out again ${ADMIN_SESSION_MINUTES} minutes after the last change.`

/** Requests that belong to a change or delete evidence, although they do not write to Intune or Entra themselves. */
const CHANGE_ROUTES = new Set(["/api/restore-directory", "/api/identity-recovery", "/api/audit/cleanup"])
/** Previews and checks before a restore. They only read, so the app can answer, but an admin's sign-in sees more. */
const PREVIEW_ROUTES = new Set(["/api/restore-preview", "/api/restore-validate"])
/** Alert actions that set up, change or check the Azure watcher, which needs the admin's Azure and Entra roles. */
const WATCHER_ACTION = /^(?!get-|list-|export-)(?:.*watcher|(?:update|revoke)-audit-watch$)/

/**
 * The tenants a request needs an admin for while app sign-in is on: those it changes, and those
 * whose Azure watcher it manages. Everything else reads with the app.
 */
export function administratorTargets(pathname: string, body: Record<string, unknown>): string[] {
  const targets = tenantWriteTargets(pathname, body)
  const tenant = typeof body.tenantId === "string" ? body.tenantId : undefined
  const action = typeof body.action === "string" ? body.action : ""
  if (tenant && (CHANGE_ROUTES.has(pathname) || (pathname === "/api/audit/logs" && (!!body.retireService || !!body.acknowledgeFailure)) || (pathname === "/api/notifications" && WATCHER_ACTION.test(action)))) targets.push(tenant)
  return [...new Set(targets.map(id => id.toLowerCase()))]
}

/** Whether a request uses the admin's sign-in when there is one, and the app otherwise. */
export function prefersAdministrator(pathname: string): boolean {
  return PREVIEW_ROUTES.has(pathname)
}
