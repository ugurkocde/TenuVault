import { sameSnapshot } from "../../shared/intune/compare"
import { liveStateHash, MCP_LIVE_ABSENT } from "../../shared/intune/live-state-hash"
import { assignmentsUnread } from "../../shared/intune/read"
import { itemName, typeForFolder } from "../../shared/intune/registry"
import { restoreCapabilities } from "../../shared/intune/restore-plan"
import { restorePermissionBlocker } from "../../shared/services/modules"
import { grantedPermissions } from "../../shared/services/token"
import { graphCaller, locateLive, readLive, recreatedLive } from "../../portal/lib/policies/graph-restore"
import { bindRestoreConnection, previewIdentityRestore } from "../restore/dispatch"
import { executionMetadata } from "../api/execution-metadata"
import type { RouteModule } from "../api/host"
import { delegatedToken, McpBackupReader, type ReadContext } from "./backup-reader"
import { redactMcpPayload } from "./redactor"
import { McpRequestError } from "./route-adapter"

interface McpActionToolsBody extends ReadContext {
  mcpOp?: string
  backupId: string
  items: Array<{ folder: string; itemId: string }>
  mode: "copy" | "replace"
  includeAssignments?: boolean
  crossTenant?: boolean
}

export function mcpScopeNamesFromBlocker(mcpBlockerText: string): string[] {
  return [...new Set(mcpBlockerText.match(/[A-Za-z]+\.(?:ReadWrite\.ConditionalAccess|ReadWrite\.AuthenticationMethod|ReadWrite\.All|Read\.All)/g) ?? [])]
}

/** Missing restore scopes for the given folders under the granted token permissions. */
export function mcpMissingScopesForFolders(
  mcpFolderNames: Iterable<string>,
  mcpGrantedPerms: ReturnType<typeof grantedPermissions>,
  mcpAppRef?: string,
): string[] {
  const mcpMissingSet = new Set<string>()
  for (const mcpFolderName of mcpFolderNames) {
    const mcpBlockerText = restorePermissionBlocker(mcpFolderName, mcpGrantedPerms, mcpAppRef)
    if (mcpBlockerText) for (const mcpScopeName of mcpScopeNamesFromBlocker(mcpBlockerText)) mcpMissingSet.add(mcpScopeName)
  }
  return [...mcpMissingSet]
}

async function mcpPreviewRestore(mcpCtx: ReadContext, mcpBody: McpActionToolsBody) {
  const mcpStorageToken = await delegatedToken(mcpCtx, "storage.azure.com")
  const mcpBackup = await McpBackupReader.open(mcpCtx, mcpStorageToken, mcpBody.backupId)
  const mcpGraphToken = await delegatedToken(mcpCtx, "graph.microsoft.com").catch(() => "")
  const mcpGranted = mcpGraphToken ? grantedPermissions(mcpGraphToken) : undefined
  const mcpGraph = mcpGraphToken
    ? bindRestoreConnection(graphCaller(mcpGraphToken, fetch, {
        tenant: mcpCtx.tenantId,
        refreshToken: () => delegatedToken(mcpCtx, "graph.microsoft.com", true),
      }), mcpCtx.tenantId)
    : undefined
  const mcpMissing = new Set<string>()
  const mcpItems = []
  for (const mcpRef of mcpBody.items) {
    const mcpFound = await mcpBackup.find(mcpRef)
    if (!mcpFound) throw new McpRequestError(404, "One of the selected items is absent from the backup inventory.")
    const mcpType = typeForFolder(mcpFound.folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : mcpFound.folder)
    const mcpSnapshot = await mcpBackup.snapshot(mcpFound)
    const mcpCaps = mcpType ? restoreCapabilities(mcpType, mcpSnapshot) : undefined
    const mcpPermBlocker = mcpType ? restorePermissionBlocker(mcpType.folder, mcpGranted, mcpCtx.appId) : undefined
    if (mcpPermBlocker) for (const s of mcpScopeNamesFromBlocker(mcpPermBlocker)) mcpMissing.add(s)
    const mcpBlockerBase = !mcpType ? "This backup file is not an Intune type TenuVault can restore."
      : mcpBody.mode === "replace" ? (mcpCaps?.replaceBlocker ?? mcpPermBlocker) : (mcpCaps?.blocker ?? mcpPermBlocker)

    let mcpLiveHash: string | null = null
    let mcpPredicted: string = mcpBody.mode === "copy" ? "create_copy" : "recreate"
    let mcpDiffSummary: string[] = []
    let mcpGuardedRunId: string | undefined
    let mcpReviewFingerprint: string | undefined
    let mcpBlocker = mcpBlockerBase
    const mcpIsIdentity = mcpType?.restoreSafety === "identity"

    const mcpLiveUnreadBlocker = "Live state could not be read; preview again"
    if (mcpIsIdentity && mcpBody.crossTenant) {
      mcpBlocker = mcpBlocker ?? "Entra configuration cannot be copied to another tenant from MCP. Use the restore review in TenuVault."
    } else if (mcpIsIdentity && !mcpGraph) {
      if (mcpBody.mode === "replace") mcpBlocker = mcpBlocker ?? mcpLiveUnreadBlocker
    } else if (mcpIsIdentity && mcpGraph && !mcpBlocker) {
      try {
        const mcpReview = await previewIdentityRestore(mcpGraph,
          { path: mcpFound.path, snapshot: mcpSnapshot, origin: "restore" },
          mcpBody.mode === "replace" ? "update" : "create")
        mcpGuardedRunId = mcpReview.runId
        mcpReviewFingerprint = mcpReview.fingerprint
        mcpDiffSummary = (mcpReview.changes ?? []).slice(0, 20).map(c => `${c.property}: ${JSON.stringify(c.before) ?? "—"} → ${JSON.stringify(c.after) ?? "—"}`)
        mcpPredicted = mcpBody.mode === "copy" ? "create_copy" : "update_in_place"
      } catch (mcpErr) {
        mcpBlocker = mcpErr instanceof Error ? mcpErr.message : "This Entra configuration could not be previewed."
      }
    } else if (!mcpBody.crossTenant && mcpType && (typeof mcpSnapshot.id === "string" || mcpType.locateBy)) {
      if (!mcpGraph) {
        if (mcpBody.mode === "replace") mcpBlocker = mcpBlocker ?? mcpLiveUnreadBlocker
      } else {
        try {
          const mcpDirectOrLocated = (typeof mcpSnapshot.id === "string" ? await readLive(mcpGraph, mcpType, mcpSnapshot.id) : undefined)
            ?? await locateLive(mcpGraph, mcpType, mcpSnapshot)
          const mcpRecreated = !mcpDirectOrLocated && mcpBody.mode === "replace" && typeof mcpSnapshot.id === "string"
            ? await recreatedLive(mcpGraph, mcpType, mcpSnapshot)
            : undefined
          const mcpCurrent = mcpDirectOrLocated ?? mcpRecreated?.object
          if (mcpCurrent) {
            mcpLiveHash = liveStateHash(mcpCurrent)
            if (mcpBody.mode === "replace") {
              const { assignments: _a, ...mcpWanted } = typeof mcpCurrent.id === "string" ? { ...mcpSnapshot, id: mcpCurrent.id } : mcpSnapshot
              const { assignments: _b, ...mcpNowObj } = mcpCurrent
              const mcpSettingsSame = sameSnapshot(mcpWanted, mcpNowObj)
              const mcpSame = mcpSettingsSame && (assignmentsUnread(mcpType, mcpSnapshot) || sameSnapshot(mcpSnapshot.assignments ?? [], mcpCurrent.assignments ?? []))
              mcpPredicted = mcpSame ? "skip_unchanged" : "update_in_place"
              const mcpChanges = !mcpSettingsSame ? mcpType.review?.(mcpSnapshot, mcpCurrent) : undefined
              if (mcpChanges) mcpDiffSummary = mcpChanges.slice(0, 20).map(c => `${c.label}: ${c.from} → ${c.to}`)
            }
          } else if (mcpBody.mode === "replace") {
            mcpPredicted = "recreate"
            mcpLiveHash = MCP_LIVE_ABSENT
          }
        } catch {
          if (mcpBody.mode === "replace") mcpBlocker = mcpBlocker ?? mcpLiveUnreadBlocker
        }
      }
    }
    if (mcpBlocker) mcpPredicted = "blocked"
    mcpItems.push({
      folder: mcpFound.folder, itemId: mcpFound.itemId, manifestPath: mcpFound.path,
      fingerprint: mcpFound.fingerprint,
      displayName: mcpType ? itemName(mcpType, mcpSnapshot).slice(0, 512) : mcpFound.displayName,
      predicted: mcpPredicted, blocker: mcpBlocker, liveHash: mcpLiveHash,
      diffSummary: mcpDiffSummary, guardedRunId: mcpGuardedRunId, reviewFingerprint: mcpReviewFingerprint,
      identity: mcpIsIdentity === true,
    })
  }
  return { backupId: mcpBackup.backupId, ownerVerified: mcpBackup.owned, items: mcpItems, missingScopes: [...mcpMissing] }
}

export const mcpActionToolsRoute: RouteModule = {
  POST: async request => {
    if (executionMetadata.getStore()?.trigger !== "mcp") return Response.json({ error: "Forbidden" }, { status: 403 })
    try {
      const mcpBody = await request.json() as McpActionToolsBody
      const { tenantId, appId, clientSecret, storageAccountName } = mcpBody
      const mcpCtx: ReadContext = { tenantId, appId, clientSecret, storageAccountName, signal: request.signal }
      if (mcpBody.mcpOp !== "preview") return Response.json({ error: "Unknown MCP action operation." }, { status: 400 })
      const mcpResult = await mcpPreviewRestore(mcpCtx, mcpBody)
      return Response.json(redactMcpPayload(mcpResult))
    } catch (mcpError) {
      if (mcpError instanceof McpRequestError) return Response.json({ error: mcpError.message }, { status: mcpError.status })
      return Response.json({ error: "The restore preview could not be completed." }, { status: 500 })
    }
  },
}
