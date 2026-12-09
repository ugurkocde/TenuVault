import { randomBytes } from "node:crypto"
import type { KeyValueStore } from "../storage/secure-store"

export type McpMode = "read-only" | "guarded-actions"

export interface McpConfig {
  enabled: boolean
  mode: McpMode
  advancedHttpEnabled: boolean
  persistentToken?: string
  /** Opt-in: start MCP-requested backups without the in-app confirmation (§9 decision 3). */
  autoAllowStartBackup?: boolean
  /** Preferred loopback port chosen in Advanced settings; the channel default applies when unset. */
  advancedHttpPort?: number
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

export function readMcpConfig(store: KeyValueStore): McpConfig {
  try {
    const mcpStoredValue = JSON.parse(store.get(MCP_CONFIG_STORE_KEY) ?? "{}")
    return {
      enabled: mcpStoredValue.enabled === true,
      mode: mcpStoredValue.mode === "guarded-actions" ? mcpStoredValue.mode : "read-only",
      advancedHttpEnabled: mcpStoredValue.advancedHttpEnabled === true,
      ...(mcpStoredValue.autoAllowStartBackup === true ? { autoAllowStartBackup: true } : {}),
      ...(mcpIsValidHttpPortNumber(mcpStoredValue.advancedHttpPort) ? { advancedHttpPort: mcpStoredValue.advancedHttpPort } : {}),
      persistentToken: typeof mcpStoredValue.persistentToken === "string" && /^[\w-]{43}$/.test(mcpStoredValue.persistentToken)
        ? mcpStoredValue.persistentToken : undefined,
    }
  } catch {
    return { ...MCP_CONFIG_DEFAULTS }
  }
}

export function saveMcpConfig(store: KeyValueStore, config: McpConfig): McpConfig {
  const mcpSavedConfig = config.advancedHttpEnabled && !config.persistentToken
    ? { ...config, persistentToken: mcpNewPersistentTokenText() }
    : config
  store.set(MCP_CONFIG_STORE_KEY, JSON.stringify(mcpSavedConfig))
  return mcpSavedConfig
}
