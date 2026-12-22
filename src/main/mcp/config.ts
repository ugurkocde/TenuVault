import { randomBytes } from "node:crypto"
import { isGuid } from "../../shared/security"
import type { KeyValueStore } from "../storage/secure-store"

export type McpMode = "read-only" | "guarded-actions"

export interface McpConfig {
  enabled: boolean
  /** A snapshot of the user's selection. Never implicitly include a newly connected tenant. */
  allowedTenantIds?: string[]
  mode: McpMode
  advancedHttpEnabled: boolean
  persistentToken?: string
  /** Opt-in to unattended starts using only the tenant's saved scope. */
  autoAllowStartBackup?: boolean
  /** Preferred loopback port chosen in Advanced settings; the channel default applies when unset. */
  advancedHttpPort?: number
}

export function mcpTenantSelection(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || !value.every(id => typeof id === "string" && isGuid(id))) return []
  return [...new Set(value.map(id => id.toLowerCase()))]
}

// A profile and its cached license can outlive the account on this computer.
// Check the current sign-ins both during setup and on each tool request.
export function signedInMcpTenants(connected: readonly string[], signedIn: readonly string[]): string[] {
  const active = new Set(signedIn.filter(isGuid).map(id => id.toLowerCase()))
  return connected.filter(id => isGuid(id) && active.has(id.toLowerCase()))
}

export function sharedMcpTenants(connected: readonly string[], config: McpConfig): string[] {
  if (!config.enabled) return []
  const allowed = new Set(mcpTenantSelection(config.allowedTenantIds))
  return connected.filter(id => isGuid(id) && allowed.has(id.toLowerCase()))
}

export function canExecuteMcpAction(config: McpConfig, autoApproved = false): boolean {
  return config.enabled && config.mode === "guarded-actions" && (!autoApproved || config.autoAllowStartBackup === true)
}

const MCP_CONFIG_STORE_KEY = "mcp.config"
const MCP_CONFIG_DEFAULTS: McpConfig = { enabled: false, mode: "read-only", advancedHttpEnabled: false }

export function mcpIsValidHttpPortNumber(mcpPortCandidate: unknown): mcpPortCandidate is number {
  return typeof mcpPortCandidate === "number" && Number.isInteger(mcpPortCandidate) &&
    mcpPortCandidate >= 1024 && mcpPortCandidate <= 65535
}

export function mcpNewPersistentTokenText(): string {
  return randomBytes(32).toString("base64url")
}

export function readMcpConfig(store: KeyValueStore, disabledByPolicy = false): McpConfig {
  // Policy applies even if the device cannot persist the reset on startup.
  if (disabledByPolicy) return { ...MCP_CONFIG_DEFAULTS }
  try {
    const mcpStoredValue = JSON.parse(store.get(MCP_CONFIG_STORE_KEY) ?? "{}")
    const allowedTenantIds = mcpTenantSelection(mcpStoredValue.allowedTenantIds)
    // An old preview build, a corrupt selection or a disabled server must never
    // implicitly share all connections or revive an old direct HTTP credential.
    const enabled = mcpStoredValue.enabled === true && allowedTenantIds.length > 0
    // Older builds let a UI click activate these privileges. Require a fresh, verified opt-in once.
    const verified = enabled && mcpStoredValue.accessVersion === 1
    const guarded = verified && mcpStoredValue.mode === "guarded-actions"
    const http = verified && mcpStoredValue.advancedHttpEnabled === true
    return {
      enabled,
      ...(enabled ? { allowedTenantIds } : {}),
      mode: guarded ? "guarded-actions" : "read-only",
      advancedHttpEnabled: http,
      ...(guarded && mcpStoredValue.autoAllowStartBackup === true ? { autoAllowStartBackup: true } : {}),
      ...(mcpIsValidHttpPortNumber(mcpStoredValue.advancedHttpPort) ? { advancedHttpPort: mcpStoredValue.advancedHttpPort } : {}),
      persistentToken: http && typeof mcpStoredValue.persistentToken === "string" && /^[\w-]{43}$/.test(mcpStoredValue.persistentToken)
        ? mcpStoredValue.persistentToken : undefined,
    }
  } catch {
    return { ...MCP_CONFIG_DEFAULTS }
  }
}

export function saveMcpConfig(store: KeyValueStore, config: McpConfig): McpConfig {
  const allowedTenantIds = mcpTenantSelection(config.allowedTenantIds)
  if (config.enabled && !allowedTenantIds.length) throw new Error("Choose a tenant before turning on Local MCP.")
  const mcpSavedConfig = { ...config,
    allowedTenantIds: config.enabled ? allowedTenantIds : undefined,
    persistentToken: config.enabled && config.advancedHttpEnabled ? config.persistentToken ?? mcpNewPersistentTokenText() : undefined,
    autoAllowStartBackup: config.enabled && config.mode === "guarded-actions" && config.autoAllowStartBackup ? true : undefined,
  }
  store.set(MCP_CONFIG_STORE_KEY, JSON.stringify({ ...mcpSavedConfig, accessVersion: 1 }))
  return mcpSavedConfig
}
