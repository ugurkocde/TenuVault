import { ADMINISTRATOR_NEEDED, APP_SIGN_IN_NAME } from "../../shared/app-sign-in"
import { RESOURCE_SCOPES } from "../../shared/constants"
import { captureTokenActor, executionMetadata } from "../api/execution-metadata"
import type { RunTokens } from "../backup/engine"
import { SignInRequiredError, type SilentTokenResult } from "./msal"
import { accessTokenClaims } from "./token-identity"

export interface TokenRoutingHost {
  /** The signed-in admin's token. Throws SignInRequiredError without one; never opens a window. */
  administrator: (tenantId: string, clientId: string, scope: string, forceRefresh: boolean) => Promise<SilentTokenResult>
  /** Whether an admin is signed in to the tenant now. */
  signedIn: (tenantId: string) => boolean
  /** Whether app sign-in is on for the tenant and can be used now. */
  readsWithApp: (tenantId: string) => boolean
  /** The tenant's Backup Reader, or null when it cannot be used. */
  reader: (tenantId: string) => RunTokens | null
  /** The admin's sign-in was used for a change, which gives it its full time again. */
  used: (tenantId: string) => void
  /** Asks the window for a sign-in. */
  askForSignIn: (tenantId: string, clientId: string, message: string, scope: string) => void
  registerStorageToken: (token: string, tenantId: string) => void
}

/**
 * Which identity a token request gets. Without app sign-in it is always the admin's. With it, the
 * app reads Microsoft Graph and Azure Storage, and the admin's sign-in is used only by work that
 * changes the tenant (executionMetadata.administrator), for Azure management, and for what only a
 * person can do, such as sending mail.
 */
export function tokenRouting(host: TokenRoutingHost) {
  const changes = (tenantId: string) => executionMetadata.getStore()?.administrator?.has(tenantId.toLowerCase()) === true

  const readingAsApp = (tenantId: string): boolean => {
    if (!host.readsWithApp(tenantId) || changes(tenantId)) return false
    return !(executionMetadata.getStore()?.prefersAdministrator && host.signedIn(tenantId))
  }

  /** The signed-in admin's token, whatever app sign-in says. Asks the window for a sign-in without one. */
  const administratorToken = async (tenantId: string, clientId: string, scope: string, forceRefresh = false): Promise<SilentTokenResult> => {
    try {
      const token = await host.administrator(tenantId, clientId, scope, forceRefresh)
      // Only a change keeps the sign-in. Reading or work in the background would otherwise keep it forever.
      if (changes(tenantId)) host.used(tenantId)
      if (scope === RESOURCE_SCOPES.storage) host.registerStorageToken(token.accessToken, tenantId)
      return token
    } catch (error) {
      if (!(error instanceof SignInRequiredError)) throw error
      const needed = host.readsWithApp(tenantId) ? new SignInRequiredError(tenantId, clientId, ADMINISTRATOR_NEEDED, error.scope, error) : error
      host.askForSignIn(tenantId, clientId, needed.prompt, needed.scope)
      throw needed
    }
  }

  const appToken = async (tenantId: string, scope: string, fresh = false): Promise<{ accessToken: string; expiresOn: Date | null }> => {
    const reader = host.reader(tenantId)
    if (!reader) throw new Error("The Backup Reader of this tenant cannot be used. Verify it in Settings > Background backups.")
    if (scope !== RESOURCE_SCOPES.graph && scope !== RESOURCE_SCOPES.storage) throw new Error("The Backup Reader cannot use this resource.")
    const storage = scope === RESOURCE_SCOPES.storage
    const accessToken = storage ? await reader.storage() : await reader.graph({ fresh })
    if (storage) host.registerStorageToken(accessToken, tenantId)
    captureTokenActor({ username: `app:${reader.registrationId}`, name: APP_SIGN_IN_NAME })
    const expires = accessTokenClaims(accessToken)?.exp
    return { accessToken, expiresOn: typeof expires === "number" ? new Date(expires * 1000) : null }
  }

  return {
    readingAsApp,
    administratorToken,
    appToken,
    /** The token for the current work. */
    tokenFor: (tenantId: string, clientId: string, scope: string, forceRefresh = false): Promise<{ accessToken: string; expiresOn: Date | null }> =>
      (scope === RESOURCE_SCOPES.graph || scope === RESOURCE_SCOPES.storage) && readingAsApp(tenantId)
        ? appToken(tenantId, scope, forceRefresh)
        : administratorToken(tenantId, clientId, scope, forceRefresh),
    /**
     * For work that needs a person's own access and may run in the background: sending mail as the
     * admin, or the Azure watcher's files. With app sign-in on it uses an admin who happens to be
     * signed in, and neither asks for a sign-in nor keeps one.
     */
    personToken: (tenantId: string, clientId: string, scope: string, forceRefresh = false): Promise<{ accessToken: string; expiresOn: Date | null }> =>
      host.readsWithApp(tenantId) && !changes(tenantId) ? host.administrator(tenantId, clientId, scope, forceRefresh) : administratorToken(tenantId, clientId, scope, forceRefresh),
  }
}
