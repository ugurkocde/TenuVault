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
}

const KEY = "mcp.config"
const DEFAULTS: McpConfig = { enabled: false, mode: "read-only", advancedHttpEnabled: false }

export function readMcpConfig(store: KeyValueStore): McpConfig {
  try {
    const value = JSON.parse(store.get(KEY) ?? "{}")
    return {
      enabled: value.enabled === true,
      mode: value.mode === "guarded-actions" ? value.mode : "read-only",
      advancedHttpEnabled: value.advancedHttpEnabled === true,
      ...(value.autoAllowStartBackup === true ? { autoAllowStartBackup: true } : {}),
      persistentToken: typeof value.persistentToken === "string" && /^[\w-]{43}$/.test(value.persistentToken)
        ? value.persistentToken : undefined,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveMcpConfig(store: KeyValueStore, config: McpConfig): McpConfig {
  const saved = config.advancedHttpEnabled && !config.persistentToken
    ? { ...config, persistentToken: randomBytes(32).toString("base64url") }
    : config
  store.set(KEY, JSON.stringify(saved))
  return saved
}
