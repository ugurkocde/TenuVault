import { execFile } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import type { McpPendingActionView } from "../../src/shared/ipc"
import { createMcpActionReview, mcpToView } from "../../src/main/mcp/action-review"
import { McpActivity } from "../../src/main/mcp/activity"
import { resolveBundledMcpBridgePath } from "../../src/main/mcp/bridge-path"
import { McpClientSetupService } from "../../src/main/mcp/client-service"
import { canExecuteMcpAction, readMcpConfig, sharedMcpTenants, signedInMcpTenants } from "../../src/main/mcp/config"
import { PendingActionQueue } from "../../src/main/mcp/pending-actions"
import { createMcpOwnerVerification } from "../../src/main/mcp/owner-verification"
import { McpRouteAdapter } from "../../src/main/mcp/route-adapter"
import { LocalMcpServer } from "../../src/main/mcp/server"
import { createMcpActionExecutor, registerMcpTools } from "../../src/main/mcp/tools"

export const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
export const privateId = "cccccccc-cccc-cccc-cccc-cccccccccccc"
export const fakeName = "Fabrikam smoke tenant"
export const backupId = "backup-2026-12-10-080000"
export const sensitiveMarker = "fixture-secret-never-send-to-model"

/** Real setup, local SDK server and native helper. Only the license, tenants and Graph data are fixtures. */
export function localMcpFixture(commands: Record<string, string> = {}, notify?: (pending: McpPendingActionView[]) => void) {
  const app = process.env.TENUVAULT_SMOKE_APP
  const source = resolveBundledMcpBridgePath({
    mcpBridgeIsPackaged: Boolean(app), mcpBridgeAppPath: process.cwd(),
    mcpBridgeResourcesPath: app ? resolve(dirname(app), process.platform === "darwin" ? "../Resources" : "resources") : "",
    mcpBridgePlatformName: process.platform, mcpBridgeArchName: process.arch,
  })
  if (!existsSync(source)) throw new Error("Build the native bridge before running client tests.")
  const home = mkdtempSync(join(tmpdir(), "TenuVault client smoke "))
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"),
    DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", COPILOT_AUTO_UPDATE: "false",
    LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local", "share"),
    PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }
  const appData = process.platform === "win32" ? env.APPDATA
    : process.platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME
  const userData = join(appData, "TenuVault")
  mkdirSync(userData, { recursive: true })
  const binary = join(home, basename(source))
  copyFileSync(source, binary)
  const values = new Map<string, string>()
  const store = {
    get: (key: string) => values.get(key) ?? null,
    set: (key: string, value: string) => { values.set(key, value) },
    delete: (key: string) => { values.delete(key) },
  }
  const config = () => readMcpConfig(store)
  const tenants = [tenantId, privateId]
  const signedIn = [tenantId.toUpperCase(), privateId]
  const eligible = () => signedInMcpTenants(tenants, signedIn)
  const calls: string[] = []
  const writes: string[] = []
  const policyPath = backupId + "/DeviceConfigurations/Fixture.json"
  const adapter = new McpRouteAdapter({
    host: { dispatch: async (request, metadata, recheck) => {
      const body = await request.json()
      calls.push(body.tenantId)
      if (body.tenantId !== tenantId || metadata?.trigger !== "mcp") throw new Error("Unplanned dispatch")
      const path = new URL(request.url).pathname
      if (path === "/api/list-backups") return Response.json({
        backups: [{ id: backupId, timestamp: "2026-12-10T08:00:00Z", status: "Success",
          scope: { included: ["DeviceConfigurations"], excluded: [], description: sensitiveMarker },
          readableTypes: ["DeviceConfigurations"], totalPolicies: 1, coverage: "complete" }],
        damagedFiles: 7, damagedFileNames: [sensitiveMarker], warnings: [sensitiveMarker],
      })
      if (path === "/api/mcp/read-backup" && body.operation === "snapshot" && body.backupId === backupId &&
        body.folder === "DeviceConfigurations" && body.itemId === "policy-1") {
        return Response.json({
          displayName: "Fabrikam screen lock", settings: { timeoutMinutes: 5, backupKey: sensitiveMarker, accessToken: sensitiveMarker },
          rawJson: { clientSecret: sensitiveMarker, scriptContent: sensitiveMarker, nested: { password: sensitiveMarker } },
        })
      }
      if (path === "/api/restore-validate") return Response.json({ ok: true })
      if (path === "/api/restore-preview") return Response.json({ items: [{ path: policyPath }] })
      if (path === "/api/mcp/action-tools" && body.mcpOp === "preview") return Response.json({
        ownerVerified: true, missingScopes: [], items: [{
          folder: "DeviceConfigurations", itemId: "policy-1", manifestPath: policyPath, fingerprint: "fixture",
          displayName: "Fixture policy", predicted: "update_in_place", liveHash: "a".repeat(64),
          diffSummary: ["Minimum length changed from 10 to 12"],
        }],
      })
      if (notify && recheck && path === "/api/restore-backup" && body.mode === "replace" &&
        body.selectedPolicies[0].path === policyPath && body.liveStateHashes[policyPath] === "a".repeat(64)) {
        recheck()
        writes.push(path)
        return Response.json({ success: true, details: { results: [{ path: policyPath, success: true, action: "updated" }] } })
      }
      throw new Error("Unexpected action")
    } },
    tenants: () => sharedMcpTenants(eligible(), config()),
    guardedActionsEnabled: auto => canExecuteMcpAction(config(), auto),
    hasSavedScope: () => true,
    profile: id => ({ tenantId: id, clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      storageAccountName: "tvlocal-" + id, name: id === tenantId ? fakeName : "Excluded customer" }),
    requireEntitlement: async () => "msp",
  })
  const activity = new McpActivity()
  const queue = new PendingActionQueue({
    mcpExecute: createMcpActionExecutor(adapter),
    mcpNotify: pending => notify?.(pending.map(mcpToView)),
  })
  const verification = { allow: true, prompts: [] as string[] }
  const verifyOwner = createMcpOwnerVerification(async message => {
    verification.prompts.push(message)
    return verification.allow
  })
  const review = createMcpActionReview(queue, config, async () => [], () => false, verifyOwner)
  const server = new LocalMcpServer({
    userData, channel: "stable", port: 0, version: "0.7.0", serverName: "tenuvault", config,
    requireEntitlement: () => adapter.requireAnyPlan(), mcpOnGuardedOff: () => queue.cancelAllPending(),
    registerTools: mcp => registerMcpTools(mcp, {
      adapter, activity, queue, mcpConfigValue: config, surfaceAction: () => {}, disclaimerRequired: () => false,
      diagnostics: {
        settings: () => ({ configuredFolders: ["DeviceConfigurations", "Groups"], savedScope: true, retentionDays: 30, attempts: [], live: [] }),
        recoveryExportRecorded: () => false,
        connection: id => ({
          tenantId: id, clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", evaluatedAt: new Date().toISOString(),
          graph: { state: "healthy", checkedAt: "2026-12-10T08:00:00Z" }, reader: { state: "notSetUp", checkedAt: null },
          storage: { state: "local", checkedAt: null }, services: [], changes: [], since: null, granted: [sensitiveMarker],
        }),
      },
      tenantInfo: () => ({ isActive: false, authState: "signed_in", disclaimerAccepted: true }),
    }),
  })
  const links: string[] = []
  const clipboard: string[] = []
  const cliDir = join(home, ".local", "bin")
  const setup = new McpClientSetupService({
    verifyOwner,
    mcpServiceStore: store, mcpServiceUserDataDir: userData, mcpServiceExecPath: "/Applications/TenuVault.app/Contents/MacOS/TenuVault",
    mcpServiceDisabledByPolicy: false, mcpServiceEligibleTenantIds: async () => eligible(),
    mcpServiceApplyConfigChange: previous => server.configChanged(previous),
    mcpServiceServerRunning: () => server.isRunning(), mcpServiceServerPort: () => server.currentPort(),
    mcpServiceServerEndpoint: () => server.currentEndpoint(), mcpServicePendingCount: () => queue.listPending().length,
    mcpServicePendingViews: review.pending, mcpServiceRecentActivity: () => activity.recentAll(100),
    mcpServiceClipboardWrite: value => { clipboard.push(value) }, mcpServiceDefaultPort: 47621,
    mcpServiceInstallDeps: {
      mcpInstallEnv: {
        mcpClientPlatformName: process.platform, mcpClientBridgeChannel: "stable", mcpClientHomeDir: home,
        mcpClientBridgePath: binary, mcpClientEnvVars: { ...env, PATH: cliDir },
        mcpClientPathExists: file => file.startsWith(home) &&
          (existsSync(file) || (dirname(file) === cliDir && Object.hasOwn(commands, basename(file)))),
      },
      mcpInstallExecFile: async (file, args, timeout) => {
        if (file.endsWith("pgrep") || file.endsWith("tasklist.exe")) return { stdout: "", stderr: "" }
        const target = file === binary ? file : dirname(file) === cliDir ? commands[basename(file)] : undefined
        if (!target) throw new Error("Unexpected executable")
        return promisify(execFile)(target, args, { cwd: home, env, timeout, encoding: "utf8" })
      },
      mcpInstallOpenExternal: async url => { links.push(url); throw new Error("Use the file fallback in the test profile") },
      mcpInstallRuntime: () => server.localRegistrationRuntime(),
      mcpInstallOdrManifestPath: join(userData, "odr.json"), mcpInstallAppVersionText: "0.7.0",
    },
  })
  return {
    setup, env, binary, home, links, clipboard, calls, writes, server, tenants, signedIn, activity, queue, review, verification,
    start: () => setup.applySettingsPatch({ enabled: true, mode: "read-only", allowedTenantIds: [tenantId] }),
    close: () => {
      server.stop()
      queue.cancelAllPending()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}
