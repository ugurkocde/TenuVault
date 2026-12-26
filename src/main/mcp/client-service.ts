import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type {
  McpClientId, McpInstallResult, McpPendingActionView, McpScreenState, McpSelfTestResult,
  McpSettingsPatch, McpSettingsView, McpSidebarStatus,
} from "../../shared/ipc"
import type { KeyValueStore } from "../storage/secure-store"
import type { McpActivityEntry } from "./activity"
import type { VerifyMcpOwner } from "./owner-verification"
import { windowsOdrRegistrationMatches } from "./odr-manifest"
import { mcpIsValidHttpPortNumber, mcpNewPersistentTokenText, mcpTenantSelection, readMcpConfig, saveMcpConfig, type McpConfig } from "./config"
import { PlanRequired } from "../../shared/plans"
import {
  mcpAppTranslocationGuard, mcpDetectClients, mcpExpectedServerEntry, mcpExpectedServerName,
  mcpHttpEndpointSnippet, mcpStdioJsonSnippet,
} from "./client-detect"
import {
  mcpBuildMcpbExport, mcpInstallClient, mcpIsClientProcessRunning, mcpProbeWindowsOdrRegistered,
  mcpRepairClientPaths, mcpRunBridgeSelfTest, mcpUninstallClient, type McpClientInstallDeps,
} from "./client-install"

export interface McpClientSetupServiceDeps {
  verifyOwner: VerifyMcpOwner
  mcpServiceStore: KeyValueStore
  mcpServiceUserDataDir: string
  mcpServiceInstallDeps: Omit<McpClientInstallDeps, "mcpInstallLocationGuard">
  /** Inputs for the macOS translocation guard, resolved once in main. */
  mcpServiceExecPath: string
  mcpServiceEligibleTenantIds: () => Promise<string[]>
  mcpServiceDisabledByPolicy: boolean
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
  const validKeys = new Set<string>([...mcpBooleanKeys, "mode", "advancedHttpPort", "allowedTenantIds"])
  if (Object.keys(mcpPatchRecord).some(key => !validKeys.has(key))) throw new Error("Invalid MCP settings.")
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
  if (mcpPatchRecord.allowedTenantIds !== undefined) {
    const ids = mcpTenantSelection(mcpPatchRecord.allowedTenantIds)
    if (mcpPatchRecord.enabled !== true || !ids.length) throw new Error("Choose a tenant before turning on Local MCP.")
    mcpValidatedPatch.allowedTenantIds = ids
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
  private revision = 0

  constructor(private readonly mcpServiceDeps: McpClientSetupServiceDeps) {}

  /** Sign-out must invalidate a pending prompt even if the same tenant signs back in. */
  invalidateVerifications(): void { this.revision++ }

  private requireCurrent(revision: number): void {
    if (revision !== this.revision) throw new Error("Local MCP access changed. Review the current settings and try again.")
  }

  private async verifyAccess(revision: number, config: McpConfig, purpose: string) {
    this.requireCurrent(revision)
    const shared = config.allowedTenantIds ?? []
    const target = shared.length === 1 ? `tenant ${shared[0]}` : `${shared.length} shared tenants`
    await this.mcpServiceDeps.verifyOwner(`will ${purpose} for ${target}.`)
    this.requireCurrent(revision)
    const eligible = await this.eligibleTenantIds()
    if (!shared.length || shared.some(id => !eligible.includes(id))) {
      throw new Error("A shared tenant is no longer signed in or eligible. Review Local MCP access.")
    }
  }

  /** Run before the first listener start. Removing the policy later still requires opt-in. */
  enforceManagedPolicy(): void {
    if (!this.mcpServiceDeps.mcpServiceDisabledByPolicy) return
    const store = this.mcpServiceDeps.mcpServiceStore
    try {
      if (readMcpConfig(store).enabled) saveMcpConfig(store, { enabled: false, mode: "read-only", advancedHttpEnabled: false })
    } catch {
      console.warn("[mcp] Local MCP disabled by policy. Could not clear the saved settings.")
    }
    try {
      if (this.readAutoLaunch()) this.writeAutoLaunch(false)
    } catch {
      console.warn("[mcp] Local MCP disabled by policy. Could not clear the launch preference.")
    }
  }

  private currentConfig(): McpConfig {
    return readMcpConfig(this.mcpServiceDeps.mcpServiceStore, this.mcpServiceDeps.mcpServiceDisabledByPolicy)
  }

  private async eligibleTenantIds(): Promise<string[]> {
    if (this.mcpServiceDeps.mcpServiceDisabledByPolicy) throw new Error("Your organization has disabled Local MCP.")
    const ids = mcpTenantSelection(await this.mcpServiceDeps.mcpServiceEligibleTenantIds())
    if (!ids.length) throw new PlanRequired("mcpServer")
    return ids
  }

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
      allowedTenantIds: mcpCurrentConfig.allowedTenantIds ?? [],
      disabledByPolicy: this.mcpServiceDeps.mcpServiceDisabledByPolicy,
      mode: mcpCurrentConfig.mode,
      autoAllowStartBackup: mcpCurrentConfig.autoAllowStartBackup === true,
      autoLaunch: mcpCurrentConfig.enabled && this.readAutoLaunch(),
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
    const mcpCurrentConfig = this.currentConfig()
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

  private currentWindowsRegistration(deps: McpClientInstallDeps, mode: McpConfig["mode"]): boolean {
    try {
      const file = deps.mcpInstallOdrManifestPath
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 1024 * 1024) return false
      return windowsOdrRegistrationMatches(readFileSync(file, "utf8"), deps.mcpInstallAppVersionText,
        deps.mcpInstallEnv.mcpClientBridgeChannel, deps.mcpInstallEnv.mcpClientBridgePath, mode)
    } catch { return false }
  }

  async screenState(): Promise<McpScreenState> {
    const mcpInstallDeps = this.mcpInstallDeps()
    const entitlement = this.eligibleTenantIds().catch(() => [])
    const mcpClients = this.mcpServiceDeps.mcpServiceDisabledByPolicy ? [] : mcpDetectClients(mcpInstallDeps.mcpInstallEnv)
    await Promise.all(mcpClients.map(async mcpClientCard => {
      if (mcpClientCard.status === "not_detected") return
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
    }))
    // Process detection may take time. Read live settings and queue state together.
    const eligibleTenantIds = await entitlement
    const mcpSettings = this.mcpSettingsView(this.currentConfig(), eligibleTenantIds.length > 0)
    const mcpEnvInputs = mcpInstallDeps.mcpInstallEnv
    const windows = mcpClients.find(client => client.id === "windows-odr" && client.status === "connected")
    if (windows && !this.currentWindowsRegistration(mcpInstallDeps, mcpSettings.mode)) {
      windows.status = "needs_repair"
      windows.detail = "The Windows registration is out of date. Unregister it, then register again to use the current tools."
    }
    return {
      settings: mcpSettings,
      eligibleTenantIds,
      clients: mcpClients,
      repairNeeded: mcpClients.filter(mcpClientCard => mcpClientCard.status === "needs_repair" && mcpClientCard.id !== "windows-odr").map(mcpClientCard => mcpClientCard.id),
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
    const revision = this.revision
    // Revoking access must also work after a license expires.
    let eligible: string[] = []
    if (mcpValidatedPatch.enabled || mcpValidatedPatch.autoLaunch || mcpValidatedPatch.autoAllowStartBackup ||
        mcpValidatedPatch.mode === "guarded-actions" || mcpValidatedPatch.advancedHttpEnabled || mcpValidatedPatch.advancedHttpPort !== undefined) {
      eligible = await this.eligibleTenantIds()
    }
    this.requireCurrent(revision)
    const mcpPreviousConfig = this.currentConfig()
    if (mcpPreviousConfig.enabled && mcpValidatedPatch.allowedTenantIds) {
      throw new Error("Turn off Local MCP before changing the shared tenants.")
    }
    if (mcpValidatedPatch.enabled && !mcpPreviousConfig.enabled) {
      const selected = mcpValidatedPatch.allowedTenantIds
      if (!selected?.length || selected.some(id => !eligible.includes(id))) {
        throw new Error("Choose at least one signed-in tenant covered by Pro, a Pro trial or Enterprise.")
      }
    }
    const mcpNextConfig: McpConfig = {
      enabled: mcpValidatedPatch.enabled ?? mcpPreviousConfig.enabled,
      allowedTenantIds: mcpValidatedPatch.allowedTenantIds ?? mcpPreviousConfig.allowedTenantIds,
      mode: mcpValidatedPatch.mode ?? mcpPreviousConfig.mode,
      advancedHttpEnabled: mcpValidatedPatch.advancedHttpEnabled ?? mcpPreviousConfig.advancedHttpEnabled,
      ...(mcpPreviousConfig.persistentToken !== undefined ? { persistentToken: mcpPreviousConfig.persistentToken } : {}),
      ...((mcpValidatedPatch.autoAllowStartBackup ?? mcpPreviousConfig.autoAllowStartBackup) === true
        ? { autoAllowStartBackup: true } : {}),
      ...(mcpValidatedPatch.advancedHttpPort !== undefined
        ? { advancedHttpPort: mcpValidatedPatch.advancedHttpPort }
        : mcpPreviousConfig.advancedHttpPort !== undefined ? { advancedHttpPort: mcpPreviousConfig.advancedHttpPort } : {}),
    }
    if (!mcpNextConfig.enabled) {
      if (mcpValidatedPatch.autoLaunch || mcpValidatedPatch.autoAllowStartBackup ||
          mcpValidatedPatch.advancedHttpEnabled || mcpValidatedPatch.mode === "guarded-actions") {
        throw new Error("Turn on Local MCP before enabling client access.")
      }
      // A fresh start must never quietly reinstate a previous HTTP token or auto-approval.
      mcpNextConfig.mode = "read-only"
      mcpNextConfig.autoAllowStartBackup = false
      mcpNextConfig.advancedHttpEnabled = false
    }
    if (mcpNextConfig.mode !== "guarded-actions" && mcpValidatedPatch.autoAllowStartBackup) throw new Error("Enable guarded actions first.")
    const changes: string[] = []
    if (mcpNextConfig.mode === "guarded-actions" && mcpPreviousConfig.mode !== "guarded-actions") changes.push("enable guarded actions")
    if (mcpNextConfig.autoAllowStartBackup && !mcpPreviousConfig.autoAllowStartBackup) changes.push("allow unattended backups of the saved scope")
    if (mcpNextConfig.advancedHttpEnabled && !mcpPreviousConfig.advancedHttpEnabled) changes.push("enable direct HTTP access")
    if (changes.length) {
      await this.verifyAccess(revision, mcpNextConfig, changes.join(" and "))
      this.requireCurrent(revision)
    }
    saveMcpConfig(this.mcpServiceDeps.mcpServiceStore, mcpNextConfig)
    const savedRevision = ++this.revision
    try {
      await this.mcpServiceDeps.mcpServiceApplyConfigChange(mcpPreviousConfig)
      if (this.revision === savedRevision && (!mcpNextConfig.enabled || mcpValidatedPatch.autoLaunch !== undefined)) {
        this.writeAutoLaunch(mcpNextConfig.enabled && mcpValidatedPatch.autoLaunch === true)
      }
    } catch (error) {
      // A failed first start must not silently turn on sharing at the next launch.
      if (this.revision === savedRevision && !mcpPreviousConfig.enabled && mcpNextConfig.enabled) {
        saveMcpConfig(this.mcpServiceDeps.mcpServiceStore, mcpPreviousConfig)
        this.revision++
        await this.mcpServiceDeps.mcpServiceApplyConfigChange(mcpNextConfig)
      }
      throw error
    } finally {
      this.notifyStatusChanged()
    }
    return this.screenState()
  }

  async installClient(mcpTargetClientId: McpClientId): Promise<McpInstallResult> {
    await this.eligibleTenantIds()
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
    await this.eligibleTenantIds()
    const mcpRepairOutcomes = await mcpRepairClientPaths(this.mcpInstallDeps())
    this.notifyStatusChanged()
    return mcpRepairOutcomes
  }

  async selfTest(): Promise<McpSelfTestResult> {
    await this.eligibleTenantIds()
    return mcpRunBridgeSelfTest(this.mcpInstallDeps())
  }

  async exportMcpb(): Promise<{ fileName: string; bytes: Buffer }> {
    await this.eligibleTenantIds()
    return mcpBuildMcpbExport(this.mcpInstallDeps())
  }

  /** Copies in main so the Advanced HTTP token never crosses IPC or reaches a log. */
  async copyAdvancedHttpToken(): Promise<boolean> {
    const revision = this.revision
    await this.eligibleTenantIds()
    const mcpCurrentConfig = this.currentConfig()
    if (!mcpCurrentConfig.enabled || !mcpCurrentConfig.advancedHttpEnabled || !mcpCurrentConfig.persistentToken) return false
    await this.verifyAccess(revision, mcpCurrentConfig, "copy the direct HTTP access token to the clipboard")
    this.requireCurrent(revision)
    this.mcpServiceDeps.mcpServiceClipboardWrite(mcpCurrentConfig.persistentToken)
    return true
  }

  async rotateAdvancedHttpToken(): Promise<McpScreenState> {
    const revision = this.revision
    await this.eligibleTenantIds()
    this.requireCurrent(revision)
    const mcpPreviousConfig = this.currentConfig()
    if (!mcpPreviousConfig.enabled || !mcpPreviousConfig.advancedHttpEnabled) throw new Error("Turn on direct HTTP access first.")
    saveMcpConfig(this.mcpServiceDeps.mcpServiceStore, {
      ...mcpPreviousConfig, persistentToken: mcpNewPersistentTokenText(),
    })
    this.revision++
    await this.mcpServiceDeps.mcpServiceApplyConfigChange(mcpPreviousConfig)
    this.notifyStatusChanged()
    return this.screenState()
  }
}
