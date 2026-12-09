import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type {
  McpClientId, McpInstallResult, McpPendingActionView, McpScreenState, McpSelfTestResult,
  McpSettingsPatch, McpSettingsView, McpSidebarStatus,
} from "../../shared/ipc"
import type { KeyValueStore } from "../storage/secure-store"
import type { McpActivityEntry } from "./activity"
import { mcpIsValidHttpPortNumber, mcpNewPersistentTokenText, readMcpConfig, saveMcpConfig, type McpConfig } from "./config"
import {
  mcpAppTranslocationGuard, mcpDetectClients, mcpExpectedServerEntry, mcpExpectedServerName,
  mcpHttpEndpointSnippet, mcpStdioJsonSnippet,
} from "./client-detect"
import {
  mcpBuildMcpbExport, mcpInstallClient, mcpIsClientProcessRunning, mcpProbeWindowsOdrRegistered,
  mcpRepairClientPaths, mcpRunBridgeSelfTest, mcpUninstallClient, type McpClientInstallDeps,
} from "./client-install"

export interface McpClientSetupServiceDeps {
  mcpServiceStore: KeyValueStore
  mcpServiceUserDataDir: string
  mcpServiceInstallDeps: Omit<McpClientInstallDeps, "mcpInstallLocationGuard">
  /** Inputs for the macOS translocation guard, resolved once in main. */
  mcpServiceExecPath: string
  mcpServiceRequireEntitlement: () => Promise<void>
  mcpServiceApplyConfigChange: (mcpPreviousConfig: McpConfig) => Promise<void>
  mcpServiceServerRunning: () => boolean
  mcpServiceServerPort: () => number | null
  mcpServiceServerEndpoint: () => string | null
  mcpServicePendingCount: () => number
  mcpServicePendingViews: () => McpPendingActionView[]
  mcpServiceRecentActivity: () => McpActivityEntry[]
  mcpServiceClipboardWrite: (mcpClipboardText: string) => void
  mcpServiceDefaultPort: number
  mcpServiceOnStatusChanged?: (mcpNextStatus: McpSidebarStatus) => void
}

const MCP_BRIDGE_PREFS_FILE_NAME = "mcp-bridge-prefs.json"

export function mcpValidateSettingsPatch(mcpPatchCandidate: unknown): McpSettingsPatch {
  if (!mcpPatchCandidate || typeof mcpPatchCandidate !== "object" || Array.isArray(mcpPatchCandidate)) {
    throw new Error("Invalid MCP settings.")
  }
  const mcpPatchRecord = mcpPatchCandidate as Record<string, unknown>
  const mcpValidatedPatch: McpSettingsPatch = {}
  const mcpBooleanKeys = ["enabled", "autoAllowStartBackup", "autoLaunch", "advancedHttpEnabled"] as const
  for (const mcpBooleanKey of mcpBooleanKeys) {
    if (mcpPatchRecord[mcpBooleanKey] !== undefined) {
      if (typeof mcpPatchRecord[mcpBooleanKey] !== "boolean") throw new Error("Invalid MCP settings.")
      mcpValidatedPatch[mcpBooleanKey] = mcpPatchRecord[mcpBooleanKey]
    }
  }
  if (mcpPatchRecord.mode !== undefined) {
    if (mcpPatchRecord.mode !== "read-only" && mcpPatchRecord.mode !== "guarded-actions") {
      throw new Error("Invalid MCP settings.")
    }
    mcpValidatedPatch.mode = mcpPatchRecord.mode
  }
  if (mcpPatchRecord.advancedHttpPort !== undefined) {
    if (!mcpIsValidHttpPortNumber(mcpPatchRecord.advancedHttpPort)) {
      throw new Error("Choose a port between 1024 and 65535.")
    }
    mcpValidatedPatch.advancedHttpPort = mcpPatchRecord.advancedHttpPort
  }
  return mcpValidatedPatch
}

export class McpClientSetupService {
  constructor(private readonly mcpServiceDeps: McpClientSetupServiceDeps) {}

  private mcpLocationGuard() {
    return mcpAppTranslocationGuard({
      mcpGuardPlatformName: this.mcpServiceDeps.mcpServiceInstallDeps.mcpInstallEnv.mcpClientPlatformName,
      mcpGuardExecPath: this.mcpServiceDeps.mcpServiceExecPath,
      mcpGuardBridgePath: this.mcpServiceDeps.mcpServiceInstallDeps.mcpInstallEnv.mcpClientBridgePath,
    })
  }

  private mcpInstallDeps(): McpClientInstallDeps {
    return { ...this.mcpServiceDeps.mcpServiceInstallDeps, mcpInstallLocationGuard: this.mcpLocationGuard() }
  }

  private mcpBridgePrefsPath(): string {
    return join(this.mcpServiceDeps.mcpServiceUserDataDir, MCP_BRIDGE_PREFS_FILE_NAME)
  }

  /** The non-secret auto-launch flag the Go bridge reads when TenuVault is closed. */
  readAutoLaunch(): boolean {
    try {
      const mcpPrefsPath = this.mcpBridgePrefsPath()
      if (!existsSync(mcpPrefsPath)) return false
      const mcpPrefsValue: unknown = JSON.parse(readFileSync(mcpPrefsPath, "utf8"))
      return (mcpPrefsValue as Record<string, unknown>)?.autoLaunch === true
    } catch {
      return false
    }
  }

  writeAutoLaunch(mcpAutoLaunchEnabled: boolean): void {
    const mcpPrefsPath = this.mcpBridgePrefsPath()
    const mcpPrefsTempPath = `${mcpPrefsPath}.${randomUUID()}.tmp`
    try {
      writeFileSync(mcpPrefsTempPath, `${JSON.stringify({ autoLaunch: mcpAutoLaunchEnabled })}\n`, "utf8")
      renameSync(mcpPrefsTempPath, mcpPrefsPath)
    } finally {
      rmSync(mcpPrefsTempPath, { force: true })
    }
  }

  private mcpEffectivePort(mcpCurrentConfig: McpConfig): number {
    return mcpCurrentConfig.advancedHttpPort ?? this.mcpServiceDeps.mcpServiceDefaultPort
  }

  private mcpSettingsView(mcpCurrentConfig: McpConfig, mcpEntitled: boolean): McpSettingsView {
    const mcpEnvInputs = this.mcpServiceDeps.mcpServiceInstallDeps.mcpInstallEnv
    const mcpGuard = this.mcpLocationGuard()
    const mcpRunningEndpoint = this.mcpServiceDeps.mcpServiceServerEndpoint()
    return {
      enabled: mcpCurrentConfig.enabled,
      mode: mcpCurrentConfig.mode,
      autoAllowStartBackup: mcpCurrentConfig.autoAllowStartBackup === true,
      autoLaunch: this.readAutoLaunch(),
      advancedHttpEnabled: mcpCurrentConfig.advancedHttpEnabled,
      advancedHttpPort: this.mcpEffectivePort(mcpCurrentConfig),
      hasAdvancedHttpToken: typeof mcpCurrentConfig.persistentToken === "string",
      entitled: mcpEntitled,
      serverRunning: this.mcpServiceDeps.mcpServiceServerRunning(),
      serverPort: this.mcpServiceDeps.mcpServiceServerPort(),
      httpEndpoint: mcpCurrentConfig.advancedHttpEnabled
        ? mcpRunningEndpoint ?? `http://127.0.0.1:${this.mcpEffectivePort(mcpCurrentConfig)}/mcp`
        : null,
      pendingCount: this.mcpServiceDeps.mcpServicePendingCount(),
      serverName: mcpExpectedServerName(mcpEnvInputs),
      bridgePath: mcpEnvInputs.mcpClientBridgePath,
      translocationBlocked: mcpGuard.blocked,
      translocationMessage: mcpGuard.message,
    }
  }

  sidebarStatus(): McpSidebarStatus {
    const mcpCurrentConfig = readMcpConfig(this.mcpServiceDeps.mcpServiceStore)
    return {
      enabled: mcpCurrentConfig.enabled,
      serverRunning: this.mcpServiceDeps.mcpServiceServerRunning(),
      pendingCount: this.mcpServiceDeps.mcpServicePendingCount(),
      mode: mcpCurrentConfig.mode,
    }
  }

  notifyStatusChanged(): void {
    try {
      this.mcpServiceDeps.mcpServiceOnStatusChanged?.(this.sidebarStatus())
    } catch {
      // The renderer may be gone; status is re-read on screen open.
    }
  }

  private async mcpEntitledNow(): Promise<boolean> {
    try {
      await this.mcpServiceDeps.mcpServiceRequireEntitlement()
      return true
    } catch {
      return false
    }
  }

  async screenState(): Promise<McpScreenState> {
    const mcpInstallDeps = this.mcpInstallDeps()
    const mcpCurrentConfig = readMcpConfig(this.mcpServiceDeps.mcpServiceStore)
    const mcpSettings = this.mcpSettingsView(mcpCurrentConfig, await this.mcpEntitledNow())
    const mcpClients = mcpDetectClients(mcpInstallDeps.mcpInstallEnv)
    for (const mcpClientCard of mcpClients) {
      if (mcpClientCard.id === "claude-desktop" || mcpClientCard.id === "windsurf") {
        mcpClientCard.clientRunning = await mcpIsClientProcessRunning(mcpInstallDeps, mcpClientCard.id)
      }
      if (mcpClientCard.id === "windows-odr" && mcpClientCard.status === "detected") {
        if (await mcpProbeWindowsOdrRegistered(mcpInstallDeps) === true) {
          mcpClientCard.status = "connected"
          mcpClientCard.canInstall = false
          mcpClientCard.canUninstall = true
        }
      }
    }
    const mcpEnvInputs = mcpInstallDeps.mcpInstallEnv
    return {
      settings: mcpSettings,
      clients: mcpClients,
      repairNeeded: mcpClients.filter(mcpClientCard => mcpClientCard.status === "needs_repair").map(mcpClientCard => mcpClientCard.id),
      activity: this.mcpServiceDeps.mcpServiceRecentActivity().map(mcpActivityEntry => ({
        id: mcpActivityEntry.id,
        timestamp: mcpActivityEntry.timestamp,
        clientName: mcpActivityEntry.clientName,
        tool: mcpActivityEntry.tool,
        ...(mcpActivityEntry.tenantId !== undefined ? { tenantId: mcpActivityEntry.tenantId } : {}),
        status: mcpActivityEntry.status,
        summary: mcpActivityEntry.summary,
      })),
      pendingActions: this.mcpServiceDeps.mcpServicePendingViews(),
      otherSnippets: {
        stdio: mcpStdioJsonSnippet(mcpExpectedServerName(mcpEnvInputs), mcpExpectedServerEntry(mcpEnvInputs)),
        http: mcpSettings.httpEndpoint !== null ? mcpHttpEndpointSnippet(mcpSettings.httpEndpoint) : null,
      },
    }
  }

  async applySettingsPatch(mcpPatchCandidate: unknown): Promise<McpScreenState> {
    const mcpValidatedPatch = mcpValidateSettingsPatch(mcpPatchCandidate)
    // Pro gate: only turning the server on needs a covered tenant.
    if (mcpValidatedPatch.enabled === true) await this.mcpServiceDeps.mcpServiceRequireEntitlement()
    const mcpPreviousConfig = readMcpConfig(this.mcpServiceDeps.mcpServiceStore)
    const mcpNextConfig: McpConfig = {
      enabled: mcpValidatedPatch.enabled ?? mcpPreviousConfig.enabled,
      mode: mcpValidatedPatch.mode ?? mcpPreviousConfig.mode,
      advancedHttpEnabled: mcpValidatedPatch.advancedHttpEnabled ?? mcpPreviousConfig.advancedHttpEnabled,
      ...(mcpPreviousConfig.persistentToken !== undefined ? { persistentToken: mcpPreviousConfig.persistentToken } : {}),
      ...((mcpValidatedPatch.autoAllowStartBackup ?? mcpPreviousConfig.autoAllowStartBackup) === true
        ? { autoAllowStartBackup: true } : {}),
      ...(mcpValidatedPatch.advancedHttpPort !== undefined
        ? { advancedHttpPort: mcpValidatedPatch.advancedHttpPort }
        : mcpPreviousConfig.advancedHttpPort !== undefined ? { advancedHttpPort: mcpPreviousConfig.advancedHttpPort } : {}),
    }
    saveMcpConfig(this.mcpServiceDeps.mcpServiceStore, mcpNextConfig)
    if (mcpValidatedPatch.autoLaunch !== undefined) this.writeAutoLaunch(mcpValidatedPatch.autoLaunch)
    await this.mcpServiceDeps.mcpServiceApplyConfigChange(mcpPreviousConfig)
    this.notifyStatusChanged()
    return this.screenState()
  }

  async installClient(mcpTargetClientId: McpClientId): Promise<McpInstallResult> {
    const mcpInstallOutcome = await mcpInstallClient(this.mcpInstallDeps(), mcpTargetClientId)
    this.notifyStatusChanged()
    return mcpInstallOutcome
  }

  async uninstallClient(mcpTargetClientId: McpClientId): Promise<McpInstallResult> {
    const mcpUninstallOutcome = await mcpUninstallClient(this.mcpInstallDeps(), mcpTargetClientId)
    this.notifyStatusChanged()
    return mcpUninstallOutcome
  }

  async repairClients(): Promise<McpInstallResult[]> {
    const mcpRepairOutcomes = await mcpRepairClientPaths(this.mcpInstallDeps())
    this.notifyStatusChanged()
    return mcpRepairOutcomes
  }

  async selfTest(): Promise<McpSelfTestResult> {
    return mcpRunBridgeSelfTest(this.mcpInstallDeps())
  }

  async exportMcpb(): Promise<{ fileName: string; bytes: Buffer }> {
    return mcpBuildMcpbExport(this.mcpInstallDeps())
  }

  /** Copies in main so the Advanced HTTP token never crosses IPC or reaches a log. */
  copyAdvancedHttpToken(): boolean {
    let mcpCurrentConfig = readMcpConfig(this.mcpServiceDeps.mcpServiceStore)
    if (mcpCurrentConfig.advancedHttpEnabled && mcpCurrentConfig.persistentToken === undefined) {
      mcpCurrentConfig = saveMcpConfig(this.mcpServiceDeps.mcpServiceStore, mcpCurrentConfig)
    }
    if (mcpCurrentConfig.persistentToken === undefined) return false
    this.mcpServiceDeps.mcpServiceClipboardWrite(mcpCurrentConfig.persistentToken)
    return true
  }

  async rotateAdvancedHttpToken(): Promise<McpScreenState> {
    const mcpPreviousConfig = readMcpConfig(this.mcpServiceDeps.mcpServiceStore)
    saveMcpConfig(this.mcpServiceDeps.mcpServiceStore, {
      ...mcpPreviousConfig, persistentToken: mcpNewPersistentTokenText(),
    })
    await this.mcpServiceDeps.mcpServiceApplyConfigChange(mcpPreviousConfig)
    this.notifyStatusChanged()
    return this.screenState()
  }
}
