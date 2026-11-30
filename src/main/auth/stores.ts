import { createHash } from "node:crypto"
import { normalizeGuid } from "../../shared/security"
import type { ICachePlugin } from "@azure/msal-node"
import type { SignedInAccount } from "../../shared/ipc"
import type { SecureStore } from "../storage/secure-store"
import type { AuthHost } from "./msal"

/** MSAL token cache for one client id, persisted in the encrypted token store. */
export function secureCachePlugin(store: Pick<SecureStore, "get" | "set">, clientId: string): ICachePlugin {
  const key = `msal.${clientId}`
  return {
    beforeCacheAccess: async (context) => {
      const serialized = store.get(key)
      if (serialized) context.tokenCache.deserialize(serialized)
    },
    afterCacheAccess: async (context) => {
      if (context.cacheHasChanged) store.set(key, context.tokenCache.serialize())
    },
  }
}

export type StoredAccount = SignedInAccount & { homeAccountId: string }

const PREFIX = "auth.account."
const PUBLIC_PREFIX = "auth.sharedClientAccount."
export const storedAccountKey = (tenantId: string) => PREFIX + normalizeGuid(tenantId)
export const publicAccountKey = (tenantId: string) => PUBLIC_PREFIX + normalizeGuid(tenantId)

const CACHE_KEY = "msal."
const OWN_CACHE_IDENTITY = "auth.ownCacheIdentity."

/** Who 0.6 last saved a token-cache.bin cache as, written in the same flush as that cache. */
export const ownCacheIdentityKey = (clientId: string) => OWN_CACHE_IDENTITY + normalizeGuid(clientId)

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** The accounts of a serialized MSAL token cache, or null when it cannot be read. */
function cacheAccounts(cache: string): Array<{ homeAccountId: string; realm: string }> | null {
  let parsed: unknown
  try { parsed = JSON.parse(cache) } catch { return null }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const section = (parsed as { Account?: unknown }).Account
  if (section === undefined) return []
  if (!section || typeof section !== "object") return null
  return Object.values(section).map(entry => {
    const account = (entry && typeof entry === "object" ? entry : {}) as { home_account_id?: unknown; realm?: unknown }
    return { homeAccountId: String(account.home_account_id ?? "").toLowerCase(), realm: String(account.realm ?? "").toLowerCase() }
  })
}

/**
 * Who a token cache is signed in as: its accounts and their tenants, without the tokens. A token
 * refresh keeps this value; a sign-in with another account or a sign-out changes it. A cache that
 * cannot be read is identified by its content.
 */
export function cacheIdentity(cache: string): string {
  const accounts = cacheAccounts(cache)
  if (!accounts) return "content:" + sha256(cache)
  const ids = [...new Set(accounts.map(account => `${account.homeAccountId}|${account.realm}`))].sort()
  return "accounts:" + sha256(JSON.stringify(ids))
}

/**
 * New sign-ins can move one cache into the same encrypted file as the connection. A cache kept in
 * token-cache.bin, which 0.5.x shares, is written in one flush with who 0.6 saved it as. Every
 * tenant on that registration reads that value at the next start, so a sign-in or sign-out by 0.6
 * is never taken for a 0.5.x change, even when the app stops right after the write.
 */
export function connectionCache(appStore: SecureStore, tokenStore: Pick<SecureStore, "get" | "setMany">): Pick<SecureStore, "get" | "set"> {
  return {
    get: key => appStore.get(key) ?? tokenStore.get(key),
    set: (key, value) => {
      if (appStore.get(key) !== null) return appStore.set(key, value)
      const own = key.startsWith(CACHE_KEY) ? { [ownCacheIdentityKey(key.slice(CACHE_KEY.length))]: cacheIdentity(value) } : {}
      tokenStore.setMany({ [key]: value, ...own })
    },
  }
}

export function stageConnectionCache(store: Pick<SecureStore, "get">, clientId: string) {
  const key = `msal.${clientId}`
  const before = store.get(key)
  let staged = before
  return {
    plugin: secureCachePlugin({ get: () => staged, set: (_key, value) => { staged = value } }, clientId),
    cacheWrites: () => {
      if (staged === null) throw new Error("Microsoft did not save this sign-in. Try again.")
      if (store.get(key) !== before) throw new Error("The saved sign-in changed during this request. Try again.")
      return { [key]: staged }
    },
  }
}

/** A stored account, or null when the stored value is unreadable or legacy-shaped. */
export function parseStoredAccount(raw: string | null): StoredAccount | null {
  if (!raw) return null
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!parsed || typeof parsed !== "object") return null
  const account = parsed as Partial<StoredAccount>
  // A corrupt or old-schema profile reads as "not signed in" instead of throwing a raw parse
  // error, so token acquisition asks for sign-in and sign-out can still delete the profile.
  if (typeof account.tenantId !== "string" || typeof account.clientId !== "string" || typeof account.username !== "string" || typeof account.homeAccountId !== "string") return null
  return account as StoredAccount
}

export function accountStore(store: SecureStore, changed?: (tenantId: string) => void, publicConnection?: (tenantId: string) => boolean): AuthHost["accountStore"] {
  const keyFor = (tenantId: string) => publicConnection?.(tenantId) ? publicAccountKey(tenantId) : storedAccountKey(tenantId)
  const get = (tenantId: string) => parseStoredAccount(store.get(keyFor(tenantId)))
  return {
    get,
    set: (account) => {
      store.set(keyFor(account.tenantId), JSON.stringify(account))
      changed?.(account.tenantId)
    },
    delete: (tenantId) => {
      store.delete(keyFor(tenantId))
      changed?.(tenantId)
    },
    list: () => {
      const tenants = new Set(store.keys().flatMap(key => {
        if (key.startsWith(PREFIX)) return [key.slice(PREFIX.length)]
        if (key.startsWith(PUBLIC_PREFIX)) return [key.slice(PUBLIC_PREFIX.length)]
        return []
      }))
      return [...tenants].flatMap(tenant => {
        const account = get(tenant)
        if (!account) return []
        const { homeAccountId: _homeAccountId, ...listed } = account
        return [listed]
      })
    },
  }
}
