import { visibleApproval } from "../../../../main/managed-backup/restore-access"
import { extractAssignmentGroupIds, parseGroupResolutions, type GroupResolutionOutcome } from "../../../../shared/intune/assigned-groups"
import { mapLimit } from "../../../../shared/map-limit"
import { applyGroupResolutions, readAssignedGroups } from "~/lib/policies/group-restore"
import { identityRestoreBlocker } from "~/lib/policies/identity-order"
import { backupStoragePath } from "../../../../shared/backup-storage"
import { auditUserFromToken, mainAuditSink } from "../../../../main/api/audit-sink"
import { AuditEventType, type AuditJobItem } from "~/lib/audit/types"
import { beginRestoreAudit, recordRestorePreparationFailure, restoreAuditItem } from "~/lib/audit/restore"
import { approvalCompletionWarning, restoreApprovals, dismissRestoreApproval, saveRestoreApproval, type RestoreApproval } from "../../../../main/storage/restore-approvals"
import { TenantWriteConflict, withTenantWrite } from "../../../../main/features/write-lock"
import { parseDependencyMappings } from "../../../../shared/intune/recovery"
import { createHash, randomUUID } from "node:crypto"
import { checkRestoreManifest, verifySnapshot, type ManifestEntry } from "~/lib/policies/backup-manifest"
import { readOwnedBackup, UNTAGGED_BACKUP } from "~/lib/policies/backup-owner"
import { validPolicyPath } from "~/lib/policies/restore"
import { graphCaller, requesterContext, resolveReplacement, Restorer, ApprovalCompletionRefused, DependencyMappingError, RestoreReconcileRequired, type RestoreOutcome } from "~/lib/policies/graph-restore"
import { PROGRESS_ID, startProgress } from "~/lib/policies/restore-progress"
import { backupOnlyRestoreMessage } from "../../../../shared/intune/restore-availability"
import { restoreOrder, typeForFolder, type Item } from "../../../../shared/intune/registry"
import type { DriftRestoreReview } from "../../../../shared/intune/drift"
import { assignmentsUnread } from "../../../../shared/intune/read"
import { DRILL_PREFIX } from "../../../../shared/intune/drill"
import { copyPrefixProblem, RESTORED_COPY_PREFIX } from "../../../../shared/intune/restore-plan"
import { grantedPermissions } from "../../../../shared/services/token"
import { type NextRequest, NextResponse } from "next/server"
import { liveStateHash, LiveDriftedError, MCP_LIVE_ABSENT } from "../../../../shared/intune/live-state-hash"
import { executionMetadata } from "../../../../main/api/execution-metadata"
import { assignmentBlocker, mcpGraphGrant, mcpMissingScopesForFolders } from "../../../../main/mcp/restore-guards"

const staleDrift = () => NextResponse.json({ code: "DRIFT_REVIEW_CHANGED", error: "The backup or live policy could not be verified against the review. Review the restore again." }, { status: 409 })
const fingerprint = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

/** MCP TOCTOU hashes are honored only for main-process MCP dispatches, never renderer bodies. */
export function mcpLiveStateHashes(body: { liveStateHashes?: unknown }): Record<string, string> | undefined {
  if (executionMetadata.getStore()?.trigger !== "mcp") return undefined
  const raw = body.liveStateHashes
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && (/^[a-f0-9]{64}$/.test(v) || v === MCP_LIVE_ABSENT)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** Per-item drift check for an MCP replace dispatch; the absent sentinel fails if anything now exists. */
export function mcpVerifyCurrentFor(mcpExpectedHash: string): (current: Item) => void {
  return (current: Item) => {
    if (mcpExpectedHash === MCP_LIVE_ABSENT) throw new LiveDriftedError()
    if (liveStateHash(current) !== mcpExpectedHash) throw new LiveDriftedError()
  }
}
export async function getAccessToken(tenantId: string, appId: string, clientSecret: string, scope: string, forceRefresh = false) {
  const tokenResponse = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: appId,
        client_secret: clientSecret,
        scope: scope,
        grant_type: "client_credentials",
        force_refresh: String(forceRefresh),
      }),
    }
  )

  if (!tokenResponse.ok) {
    throw new Error("Failed to get access token")
  }

  const tokenData = await tokenResponse.json()
  return tokenData.access_token
}

const blobUrl = (storageAccountName: string, name: string) => `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`
const storageHeaders = (storageToken: string) => ({ 'x-ms-version': '2021-12-02', Authorization: `Bearer ${storageToken}` })

async function readSnapshot(policyPath: string, storageAccountName: string, storageToken: string, expected?: ManifestEntry): Promise<Item> {
  const response = await fetch(blobUrl(storageAccountName, policyPath), { headers: storageHeaders(storageToken) })
  if (!response.ok) throw new Error("Failed to fetch from backup")
  const snapshot = await response.json() as Item
  verifySnapshot(snapshot, expected)
  return snapshot
}

async function restoreSinglePolicy(restorer: Restorer, policyPath: string, storageAccountName: string, storageToken: string, expected?: ManifestEntry, repairToken?: string, verifyCurrent?: (current: Item) => void, reviewedSnapshot?: Item): Promise<RestoreOutcome> {
  try {
    if (repairToken) return await restorer.repair(policyPath, repairToken)
    return await restorer.restore(policyPath, reviewedSnapshot ?? await readSnapshot(policyPath, storageAccountName, storageToken, expected), undefined, verifyCurrent)
  } catch (error) {
    return { success: false, path: policyPath, error: error instanceof Error ? error.message : "Unknown error" }
  }
}

export async function POST(request: NextRequest) {
  let body: any
  let preparationFailed: (() => void) | undefined
  try {
    body = await request.json()
    if (body.approvalAction) return await approvalAction(body)
    if (body.justification !== undefined && (typeof body.justification !== "string" || body.justification.length > 700)) return NextResponse.json({ error: "Justification must be at most 700 characters" }, { status: 400 })
    const {
      tenantId,
      appId,
      clientSecret,
      storageAccountName,
      backupId,
      restoreType,
      selectedPolicies,
      mode = 'copy',
      assignments = false,
      targetTenants,
      progressId,
      prefix,
    } = body

    if (!tenantId || !appId || !clientSecret || !storageAccountName || !backupId) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(backupId) || !['full', 'selective'].includes(restoreType ?? 'full') || !['copy', 'replace'].includes(mode) || typeof assignments !== 'boolean') {
      return NextResponse.json({ error: 'Invalid backup or restore type' }, { status: 400 })
    }
    // An admin's prefix names copies in the backup's tenant. A recovery drill uses its own prefix for
    // unassigned copies, also in another tenant.
    if (prefix !== undefined) {
      const problem = prefix === DRILL_PREFIX ? null : copyPrefixProblem(prefix)
      if (problem) return NextResponse.json({ error: problem }, { status: 400 })
      if (mode !== 'copy' || (prefix === DRILL_PREFIX ? assignments : targetTenants !== undefined)) {
        return NextResponse.json({ error: 'Invalid copy name prefix' }, { status: 400 })
      }
    }
    if (progressId !== undefined && (typeof progressId !== 'string' || !PROGRESS_ID.test(progressId))) {
      return NextResponse.json({ error: 'Invalid progress ID' }, { status: 400 })
    }
    if (restoreType === 'selective' && (!Array.isArray(selectedPolicies) || !selectedPolicies.length || selectedPolicies.some((p: any) => !validPolicyPath(p?.path, backupId)) || new Set(selectedPolicies.map((p: any) => p.path)).size !== selectedPolicies.length)) {
      return NextResponse.json({ error: 'Select unique policy files from the chosen backup' }, { status: 400 })
    }

    // Copying to other tenants (MSP): each target is written with its own sign-in, as copies
    // under the original names, without assignments.
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (targetTenants !== undefined && (!Array.isArray(targetTenants) || !targetTenants.length || targetTenants.length > 50 || mode !== 'copy' || assignments ||
      targetTenants.some((t: any) => !guid.test(t?.tenantId ?? '') || !guid.test(t?.appId ?? '') || String(t.tenantId).toLowerCase() === String(tenantId).toLowerCase()))) {
      return NextResponse.json({ error: 'Choose other connected tenants to copy to. Copies are created without assignments.' }, { status: 400 })
    }

    const mcp = executionMetadata.getStore()?.trigger === "mcp"
    const mcpLiveHashes = mcpLiveStateHashes(body)
    const driftReview: DriftRestoreReview | undefined = body.driftReview
    if (driftReview !== undefined) {
      if (!driftReview || mcp || targetTenants || restoreType !== "selective" || selectedPolicies.length !== 1 ||
          selectedPolicies[0].repairToken !== undefined || driftReview.path !== selectedPolicies[0].path ||
          typeof driftReview.sourceId !== "string" || !driftReview.sourceId || !fingerprint(driftReview.sourceHash)) return staleDrift()
      const target = selectedPolicies[0].reviewedTarget
      if (mode === "replace") {
        if (target === null ? driftReview.liveHash !== null : typeof target !== "string" || !target || !fingerprint(driftReview.liveHash)) return staleDrift()
      } else {
        if (driftReview.liveHash !== undefined || target !== undefined) return staleDrift()
        if (assignments && body.confirmAssignedCopy !== true) return NextResponse.json({ error: "Confirm the assigned copy before restoring." }, { status: 400 })
      }
    }
    if (mcp) {
      if (restoreType !== "selective" || selectedPolicies.length > 10 || body.groupResolutions || body.dependencyMappings ||
          selectedPolicies.some((item: { path: string; repairToken?: string }) => item.repairToken ||
            (mode === "replace" && !mcpLiveHashes?.[item.path]))) {
        return NextResponse.json({ error: "Preview the selected policies in TenuVault again." }, { status: 409 })
      }
    }

    let groupResolutions
    try { groupResolutions = parseGroupResolutions(body.groupResolutions) }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid group resolutions" }, { status: 400 }) }
    if (groupResolutions.length && (!assignments || targetTenants)) {
      return NextResponse.json({ error: "Group resolutions require restoring assignments in the backup's tenant." }, { status: 400 })
    }
    const groupChanges = groupResolutions.some(decision => decision.action !== "skip")
    if (groupChanges && body.confirmGroupChanges !== true) {
      return NextResponse.json({ error: "Confirm group changes before restoring." }, { status: 400 })
    }
    // Lab only: members are added under restored IDs, so identity restores must be settled before any write.
    for (const target of targetTenants ?? [{ tenantId }]) {
      const blocker = await identityRestoreBlocker(target.tenantId)
      if (blocker) return NextResponse.json({ error: blocker }, { status: 409 })
    }
    const reviewedTargets = new Map<string, string | null>()
    if (!mcp && mode === "replace" && restoreType === "selective") {
      for (const item of selectedPolicies) {
        if (item.reviewedTarget !== undefined) reviewedTargets.set(item.path, item.reviewedTarget)
      }
    }

    let dependencyMappings
    try { dependencyMappings = parseDependencyMappings(body.dependencyMappings) }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid dependency mappings" }, { status: 400 }) }
    if (dependencyMappings.length && (targetTenants?.length !== 1 || body.confirmMappings !== true)) return NextResponse.json({ error: "Review mappings and select exactly one target tenant" }, { status: 400 })
    const repairSelections = Array.isArray(selectedPolicies) ? selectedPolicies.filter((p: any) => p.repairToken !== undefined) : []
    if (repairSelections.some((p: any) => typeof p.repairToken !== 'string' || !guid.test(p.repairToken)) ||
      (repairSelections.length && (restoreType !== 'selective' || targetTenants?.length > 1))) {
      return NextResponse.json({ error: 'Repair requests must select one target and valid repair tokens' }, { status: 400 })
    }

    const jobId = randomUUID()
    const destinations: string[] = targetTenants?.map((target: { tenantId: string }) => target.tenantId.toLowerCase()) ?? [tenantId.toLowerCase()]
    const results: Array<RestoreOutcome & { targetTenantId?: string; retryJobId?: string }> = []
    let restoredCount = 0
    let approvalCount = 0
    let failedCount = 0
    let skippedCount = 0
    let unchangedCount = 0
    let partialCount = 0
    let groupResults: GroupResolutionOutcome[] = []
    let groupWarnings: string[] = []

    const finish = (duration: number) => {
      const done = targetTenants
        ? `Copied ${restoredCount} item${restoredCount === 1 ? '' : 's'} to ${targetTenants.length} tenant${targetTenants.length === 1 ? '' : 's'}`
        : mode === 'copy'
        ? `Created ${restoredCount} ${assignments ? '' : 'unassigned '}${prefix ?? RESTORED_COPY_PREFIX} cop${restoredCount === 1 ? 'y' : 'ies'}`
        : `Restored ${restoredCount} item${restoredCount === 1 ? '' : 's'} in place`
      // Replace in place leaves items that already match the backup alone; they count as done.
      const handled = restoredCount + unchangedCount
      return NextResponse.json({
        success: failedCount === 0 && approvalCount === 0 && handled > 0,
        jobId: jobId,
        status: handled === 0 && approvalCount > 0 && failedCount === 0 && partialCount === 0 ? "AwaitingApproval" : partialCount > 0 || approvalCount > 0 ? "PartiallyCompleted" : handled === 0 ? "Failed" : failedCount > 0 ? "PartiallyCompleted" : "Completed",
        message: `${done}${approvalCount ? `; ${approvalCount} awaiting approval` : ""}; ${failedCount} failed${unchangedCount ? `; ${unchangedCount} already matched the backup` : ''}${skippedCount ? `; ${skippedCount} kept as reference only` : ''}`,
        details: {
          approvalCount,
          restoredCount,
          failedCount,
          partialCount,
          skippedCount,
          unchangedCount,
          duration,
          results,
          ...(groupResults.length ? { groupResults, groupWarnings } : {}),
        }
      })
    }

    const selectablePaths: string[] = []
    const backupOnly = new Map<string, RestoreOutcome>()
    if (restoreType === 'selective') {
      for (const { path } of selectedPolicies as Array<{ path: string }>) {
        const message = backupOnlyRestoreMessage(path.split('/')[1] ?? '')
        if (message) backupOnly.set(path, { path, success: false, action: 'skipped', error: message })
        else selectablePaths.push(path)
      }
      if (!selectablePaths.length) {
        for (const destination of destinations) {
          for (const result of backupOnly.values()) {
            results.push(targetTenants ? { ...result, targetTenantId: destination } : { ...result, retryJobId: jobId })
          }
        }
        skippedCount = results.length
        if (progressId) {
          const progress = startProgress(progressId, skippedCount)
          progress.done = skippedCount
          progress.results.push(...results)
          progress.finished = true
        }
        return finish(0)
      }
    }
    const eligibleRepairs = repairSelections.filter((p: { path: string }) => !backupOnly.has(p.path))

    const action = mode === 'replace' ? 'Restore backup in place' : 'Restore backup as policy copies'
    const destinationTokens: string[] = []
    let correlated: string = jobId
    preparationFailed = () => {
      for (const [index, destination] of destinations.entries()) {
        void recordRestorePreparationFailure({
          destination, sourceTenantId: tenantId, graphToken: destinationTokens[index], sourceBackupId: backupId, operationId: correlated, runId: jobId, action,
        }).catch(() => console.warn('[audit] Restore preparation failure could not be recorded'))
      }
    }

    // Get access tokens for both Storage and Graph API
    const [storageToken, graphToken] = await Promise.all([
      getAccessToken(tenantId, appId, clientSecret, "https://storage.azure.com/.default"),
      getAccessToken(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default")
    ])
    if (!targetTenants) destinationTokens[0] = graphToken

    // A shared container can hold other tenants' backups; never restore one of those. Everyone who
    // can write to the backup container is trusted like an Intune admin, so every backup that names
    // this tenant supports each restore mode, and its manifest vouches for completeness and
    // fingerprints. A backup that records no tenant can only be restored as an unassigned copy.
    const readBlob = (name: string) => fetch(blobUrl(storageAccountName, name), { headers: storageHeaders(storageToken) })
    const owned = await readOwnedBackup(readBlob, backupId, tenantId, storageAccountName)
    if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
    if (!owned.owned && (mcp || driftReview || mode === 'replace' || assignments)) return NextResponse.json({ error: UNTAGGED_BACKUP }, { status: 400 })
    const metadata = owned.metadata

    // Correlate the completed operation with its desktop audit event.
    const actor = auditUserFromToken(graphToken, tenantId)?.id.toLowerCase()
    const repairScope = (target: string) => JSON.stringify([tenantId, storageAccountName, backupId, target.toLowerCase(), mode, assignments, dependencyMappings])
    const correlationSource = JSON.stringify([String(tenantId).toLowerCase(), storageAccountName, backupId])
    const prior = actor && typeof body.retryOf === "string" && guid.test(body.retryOf) ? mainAuditSink()?.restoreCorrelation(body.retryOf) : undefined
    correlated = prior?.actor === actor && prior?.source === correlationSource && destinations.every(id => prior.destinations.includes(id))
      && Date.now() - prior.at < 60 * 60_000 ? prior.operationId : jobId

    // Start the restore process
    const startTime = new Date()

    let paths: string[]
    if (restoreType === 'selective') {
      paths = selectablePaths
    } else if (owned.metadata?.LargeItems) {
      paths = Object.entries(owned.metadata.Items ?? {}).map(([key, value]) => `${backupId}/${key.split('/')[0]}/${(value as { file: string }).file}`)
    } else {
      // Full restore - fetch all policies from the backup
      const policyFiles: string[] = []
      const seenMarkers = new Set<string>()
      let marker = ""
      const decodeXml = (value: string) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      do {
        const listUrl = new URL(`https://${storageAccountName}.blob.core.windows.net/intune-backups`)
        listUrl.search = new URLSearchParams({ restype: 'container', comp: 'list', prefix: `${backupId}/`, marker }).toString()
        const listResponse = await fetch(listUrl, { headers: { 'x-ms-version': '2021-12-02', Authorization: `Bearer ${storageToken}` } })
        if (!listResponse.ok) throw new Error('Failed to list backup contents')
        const xmlText = await listResponse.text()
        for (const match of xmlText.matchAll(/<Blob>[\s\S]*?<Name>(.*?)<\/Name>[\s\S]*?<\/Blob>/g)) {
          const blobName = decodeXml(match[1] ?? '')
          if (validPolicyPath(blobName, backupId)) policyFiles.push(blobName)
        }
        marker = decodeXml(/<NextMarker>([^<]*)<\/NextMarker>/.exec(xmlText)?.[1] ?? '')
        if (marker && seenMarkers.has(marker)) throw new Error('Storage returned a repeated continuation marker')
        seenMarkers.add(marker)
      } while (marker)
      paths = policyFiles
    }

    const auditProgress: { save?: (result: RestoreOutcome) => void; submitted?: (result: RestoreOutcome) => void } = {}
    const onProgress = (result: RestoreOutcome) => auditProgress.save?.(result)
    const onSubmitted = (result: RestoreOutcome) => auditProgress.submitted?.(result)
    const graph = graphCaller(graphToken, fetch, { tenant: tenantId, refreshToken: () => getAccessToken(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default", true) })
    const granted = mcp ? mcpGraphGrant(graphToken) : grantedPermissions(graphToken)
    const targets: Array<{ restorer: Restorer; graphToken: string; targetTenantId?: string }> = targetTenants
      ? await Promise.all((targetTenants as Array<{ tenantId: string; appId: string }>).map(async (target, index) => {
          const targetToken = await getAccessToken(target.tenantId, target.appId, clientSecret, "https://graph.microsoft.com/.default")
          destinationTokens[index] = targetToken
          return {
            targetTenantId: target.tenantId.toLowerCase(), graphToken: targetToken,
            restorer: new Restorer(graphCaller(targetToken, fetch, { tenant: target.tenantId, refreshToken: () => getAccessToken(target.tenantId, target.appId, clientSecret, "https://graph.microsoft.com/.default", true) }),
              { mode: 'copy', assignments: false, prefix: prefix ?? '', crossTenant: true, repairScope: repairScope(target.tenantId), granted: mcp ? mcpGraphGrant(targetToken) : grantedPermissions(targetToken), clientId: target.appId, operationId: correlated, auditProgress: onProgress, auditSubmitted: onSubmitted }),
          }
        }))
      : [{ graphToken, restorer: new Restorer(graph, { mode, assignments, ...(prefix ? { prefix } : {}),
        verifyTarget: (path, id) => {
          if (reviewedTargets.has(path) && reviewedTargets.get(path) !== id) {
            throw new Error("The replacement target changed after preview. Review the restore again.")
          }
        },
        verifyMissing: mcp ? path => { if (mcpLiveHashes?.[path] !== MCP_LIVE_ABSENT) throw new LiveDriftedError() } : undefined,
        guardedRunId: typeof body.guardedRunId === "string" ? body.guardedRunId : undefined, approvalContext: requesterContext(graphToken, tenantId, body.justification), repairScope: repairScope(tenantId), granted, clientId: appId, operationId: correlated, auditProgress: onProgress, auditSubmitted: onSubmitted }) }]
    try {
      if (dependencyMappings.length) for (const { restorer } of targets) await restorer.mapDependencies(dependencyMappings)
    } catch (error) {
      if (error instanceof DependencyMappingError && error.status === 404) return NextResponse.json({ error: error.message }, { status: 400 })
      throw error
    }

    const checked = checkRestoreManifest(metadata, backupId, paths, restoreType !== 'selective')
    if (!checked.ok) return driftReview ? staleDrift() : NextResponse.json({ error: checked.error }, { status: 400 })
    const manifest = checked.manifest
    // Pin the reviewed bytes across group resolution and policy execution. A fresh manifest
    // alone does not establish that the admin reviewed the version now in storage.
    let reviewedSnapshot: Item | undefined
    const verifyDriftLive = driftReview && mode === "replace" ? (current: Item) => {
      if (liveStateHash(current) !== driftReview.liveHash) throw new Error("The live policy or assignments changed after preview. Review the restore again.")
    } : undefined
    if (driftReview) {
      const folder = driftReview.path.split("/")[1]!
      const type = typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
      if (!type?.assign || type.assign === "post") return staleDrift()
      try {
        reviewedSnapshot = await readSnapshot(driftReview.path, storageAccountName, storageToken, manifest?.get(driftReview.path))
        if (reviewedSnapshot.id !== driftReview.sourceId || liveStateHash(reviewedSnapshot) !== driftReview.sourceHash ||
            !Array.isArray(reviewedSnapshot.assignments) || assignmentsUnread(type, reviewedSnapshot)) return staleDrift()
        // Check before any group write. Restorer resolves and checks the live target again
        // after group changes, immediately before deciding whether to update or recreate.
        if (verifyDriftLive) {
          const target = await resolveReplacement(graph, type, reviewedSnapshot)
          if ((target?.id ?? null) !== reviewedTargets.get(driftReview.path)) return staleDrift()
          if (target) verifyDriftLive(target.object)
        }
      } catch { return staleDrift() }
    }
    if (mcp) {
      // The current backup must match the one the admin reviewed, even if a different
      // manifest and its matching files have replaced it in the meantime.
      for (const item of selectedPolicies as Array<{ path: string; id: string; hash: string }>) {
        const entry = manifest?.get(item.path)
        if (!entry || entry.id !== item.id || entry.hash !== item.hash) {
          return NextResponse.json({ error: "The backup changed since preview. Preview again." }, { status: 409 })
        }
      }
      for (const target of targets) {
        const grant = mcpGraphGrant(target.graphToken)
        if (grant?.kind !== "delegated" || mcpMissingScopesForFolders(paths.map(path => path.split("/")[1]!), grant).length) {
          return NextResponse.json({ error: "Check delegated restore access in TenuVault." }, { status: 403 })
        }
      }
      if (assignments) {
        const snapshots = await mapLimit(paths, 6, path => readSnapshot(path, storageAccountName, storageToken, manifest?.get(path)))
        const blocker = await assignmentBlocker(graph, snapshots, granted)
        if (blocker) return NextResponse.json({ error: blocker }, { status: 409 })
      }
    }
    let groupsFailed = false
    if (groupResolutions.length) {
      if (groupChanges) {
        // Only resolve groups assigned to an item selected for this run, using verified backup data.
        const referenced = new Set<string>()
        await mapLimit(paths, 6, async path => {
          try {
            const snapshot = reviewedSnapshot ?? await readSnapshot(path, storageAccountName, storageToken, manifest?.get(path))
            for (const id of extractAssignmentGroupIds(snapshot)) referenced.add(id)
          } catch { /* The regular restore loop reports the unreadable snapshot. */ }
        })
        if (groupResolutions.some(decision => decision.action !== "skip" && !referenced.has(decision.sourceGroupId))) {
          return NextResponse.json({ error: "Resolve only Entra groups assigned to selected backup items." }, { status: 400 })
        }
      }
      const assignedGroups = groupChanges ? await readAssignedGroups(readBlob, backupId, metadata) : null
      const applied = await applyGroupResolutions(graph, groupResolutions, assignedGroups, granted, tenantId)
      groupResults = applied.results
      groupWarnings = applied.warnings
      groupsFailed = groupResults.some(group => group.action === "failed")
      if (!groupsFailed) targets[0]!.restorer.mapGroups(applied.mappings)
    }

    // Keep the normal per-item progress and audit trail, but never fall back to the
    // source assignments after a requested change failed. A fresh review is required.
    const progress = progressId ? startProgress(progressId, (paths.length + backupOnly.size) * targets.length) : null
    preparationFailed = undefined
    try {
      const ordered = restoreOrder([...paths, ...backupOnly.keys()])
      for (const { restorer, targetTenantId, graphToken: targetToken } of targets) {
        const firstRepair = eligibleRepairs[0]
        const operationId = (firstRepair && restorer.repairOperationId(firstRepair.path, firstRepair.repairToken)) || correlated
        const audit = beginRestoreAudit({
          destination: targetTenantId ?? tenantId, sourceTenantId: tenantId, graphToken: targetToken, sourceBackupId: backupId, operationId, runId: jobId,
          correlation: actor ? { actor, source: correlationSource, destinations, operationId, at: Date.now() } : undefined,
          action,
          items: ordered.map(path => restoreAuditItem(path, undefined, manifest?.get(path)?.id)),
        })
        try {
          for (const [index, path] of ordered.entries()) {
            if (progress) progress.current = path
            const sourceId = manifest?.get(path)?.id
            audit?.started(index)
            auditProgress.save = result => {
              audit?.item(index, restoreAuditItem(path, result, sourceId))
              if (progress && result.action === 'created' && result.policyId && !progress.created.some(entry => entry.path === path && entry.targetTenantId === targetTenantId)) {
                progress.created.push({ path, policyId: result.policyId, policyName: result.policyName, ...(targetTenantId ? { targetTenantId } : {}) })
              }
            }
            auditProgress.submitted = result => {
              const item: AuditJobItem = restoreAuditItem(path, result, sourceId)
              audit?.item(index, item, true)
              beginRestoreAudit({
                destination: targetTenantId ?? tenantId, sourceTenantId: tenantId, graphToken: targetToken, sourceBackupId: backupId,
                operationId, runId: jobId, stage: "approval-submit", action: "Restore submitted for approval",
                eventType: AuditEventType.CONFIG_UPDATED, items: [item],
              })?.finish()
            }
            const mcpExpectedHash = mcpLiveHashes?.[path]
            const result: RestoreOutcome = backupOnly.get(path) ?? (groupsFailed
              ? { path, success: false, retryable: false, auditUncertain: false, error: "No policies or apps were written. Review the failed Entra group changes and start a new restore." }
              : await restoreSinglePolicy(restorer, path, storageAccountName, storageToken, manifest?.get(path), eligibleRepairs.find((p: any) => p.path === path)?.repairToken,
                  mode === "replace" && typeof mcpExpectedHash === "string" ? mcpVerifyCurrentFor(mcpExpectedHash) : verifyDriftLive, reviewedSnapshot))
            auditProgress.save(result)
            auditProgress.save = undefined
            auditProgress.submitted = undefined
            const { auditSourceId: _sourceId, auditPlanned: _planned, auditApplied: _applied,
              auditApprover: _approver, auditUncertain: _uncertain, auditSteps: _steps, ...outcome } = result
            const entry = targetTenantId ? { ...outcome, targetTenantId } : { ...result, retryJobId: jobId }
            results.push(entry)
            if (result.partial) partialCount++
            if (result.action === 'unchanged') unchangedCount++
            else if (result.success) restoredCount++
            else if (result.action === 'skipped') skippedCount++
            else if (result.approval) approvalCount++
            else failedCount++
            if (progress) {
              progress.done++
              progress.results.push(entry)
              progress.updatedAt = Date.now()
            }
          }
        } finally {
          audit?.finish()
        }
      }
    } finally {
      if (progress) {
        progress.finished = true
        progress.current = null
      }
    }

    const endTime = new Date()
    const duration = Math.round((endTime.getTime() - startTime.getTime()) / 1000)

    return finish(duration)
  } catch (error) {
    console.error("Restore backup could not finish")

    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error while restoring" },
      { status: 500 }
    )
  } finally {
    preparationFailed?.()
  }
}

const approvalLocks = new Set<string>()
async function approvalAction(body: any): Promise<Response> {
  const { tenantId, appId, clientSecret, approvalAction: action, approvalId } = body
  if (typeof tenantId !== "string" || !/^[0-9a-f-]{36}$/i.test(tenantId) || !appId || !clientSecret) return NextResponse.json({ error: "Tenant credentials are required" }, { status: 400 })
  if (action === "list" && !body.refresh) return NextResponse.json({ records: restoreApprovals(tenantId).filter(visibleApproval).map(record => approvalRow(record, false)) })
  const token = await getAccessToken(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default")
  const context = requesterContext(token, tenantId)
  const graph = graphCaller(token, fetch, { tenant: tenantId, refreshToken: () => getAccessToken(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default", true) })
  if (action === "detect") {
    try {
      const result = await graph("GET", "deviceManagement/operationApprovalPolicies?$top=1")
      return NextResponse.json({ enabled: result.status === 200 && Array.isArray(result.body.value) && result.body.value.length > 0 })
    } catch { return NextResponse.json({ enabled: false }) }
  }
  if (!context) return NextResponse.json({ error: "Sign in with the requester account to manage restore approvals" }, { status: 403 })
  if (action === "list") {
    const restorer = new Restorer(graph, { mode: "copy", assignments: false, approvalContext: context })
    const records = restoreApprovals(tenantId).filter(visibleApproval).filter(record => !(record.status === "completed" && record.stepNumber === 0))
    const refreshed = await Promise.all(records.map(async record => {
      try { return body.refresh ? await restorer.refreshApproval(record) : record } catch { return record }
    }))
    return NextResponse.json({ records: refreshed.map(record => approvalRow(record, record.requesterId.toLowerCase() === context.requesterId.toLowerCase())) })
  }
  const record = restoreApprovals(tenantId).filter(visibleApproval).find(entry => entry.id === approvalId)
  if (!record) return NextResponse.json({ error: "Request not found" }, { status: 404 })
  if (action === "submit" || action === "complete") {
    const blocker = await identityRestoreBlocker(tenantId)
    if (blocker) return NextResponse.json({ error: blocker }, { status: 409 })
  }
  // A request an OpenIntuneBaseline run started updates that run's undo record, so it takes the
  // tenant's write lock like the run itself and never interleaves with a deployment.
  if (record.origin === "oib" && ["submit", "complete", "withdraw"].includes(action)) {
    try {
      return await withTenantWrite(tenantId, "OpenIntuneBaseline approval", () => settleApproval(body, record, token, context, graph))
    } catch (error) {
      if (error instanceof TenantWriteConflict) return NextResponse.json({ error: error.message }, { status: 409 })
      throw error
    }
  }
  return settleApproval(body, record, token, context, graph)
}

async function settleApproval(body: any, record: RestoreApproval, token: string, context: NonNullable<ReturnType<typeof requesterContext>>, graph: ReturnType<typeof graphCaller>): Promise<Response> {
  const { tenantId, appId, approvalAction: action } = body
  const oib = record.origin === "oib"
  const completion = action === "complete"
  const key = `${tenantId.toLowerCase()}:${record.id}`
  if (approvalLocks.has(key)) return NextResponse.json({ error: "This request is already being processed" }, { status: 409 })
  approvalLocks.add(key)
  const stage = action === "submit" ? "approval-submit" : action === "complete" ? "approval-complete" : "approval-withdraw"
  const eventId = completion ? createHash("sha256").update(`approval-complete:${tenantId.toLowerCase()}:${record.id.toLowerCase()}`).digest("hex") : undefined
  const approval = record.auditApprover ?? { system: "intune" as const, requestId: record.id }
  const initialItem = { ...restoreAuditItem(record.backupPath, undefined, record.snapshotId), ...(completion ? { approval } : {}) }
  const recordAttempt = completion ? record.continuationPending || record.status !== "completed" : ["submit", "withdraw"].includes(action)
  const audit = recordAttempt ? beginRestoreAudit({
    destination: tenantId, graphToken: token, sourceBackupId: record.backupPath.split("/")[0]!,
    operationId: record.operationId ?? record.id, stage, eventId, runId: eventId,
    eventType: action === "complete" ? AuditEventType.RESTORE_COMPLETED : AuditEventType.CONFIG_UPDATED,
    action: action === "submit" ? oib ? "OpenIntuneBaseline change submitted for approval" : "Restore submitted for approval" : action === "complete" ? oib ? "Complete approved OpenIntuneBaseline change" : "Complete approved restore item" : "Approval request withdrawn",
    items: [initialItem],
  }) : undefined
  if (!completion) audit?.started(0)
  const capture = (outcome: RestoreOutcome) => {
    audit?.item(0, restoreAuditItem(record.backupPath, outcome, record.snapshotId))
    return outcome
  }
  let completionDispatched = false
  let completionProgress: RestoreOutcome | undefined
  const restorer = new Restorer(graph, {
    mode: "copy", assignments: false, approvalContext: context, granted: grantedPermissions(token), clientId: appId, operationId: record.operationId ?? record.id,
    auditApprovalDispatched: () => {
      completionDispatched = true
      audit?.started(0)
    },
    auditProgress: outcome => {
      if (!completion) return
      completionProgress = outcome
      capture(outcome)
    },
    auditApprovalCompleted: outcome => {
      if (!completion) return
      audit?.ready(0, restoreAuditItem(record.backupPath, outcome, record.snapshotId))
    },
    auditSubmitted: outcome => {
      if (action === "submit") {
        capture(outcome)
        audit?.finish()
        return
      }
      if (completion) beginRestoreAudit({
        destination: tenantId, graphToken: token, sourceBackupId: record.backupPath.split("/")[0]!,
        operationId: record.operationId ?? record.id, stage: "approval-submit", action: oib ? "OpenIntuneBaseline change submitted for approval" : "Restore submitted for approval",
        eventType: AuditEventType.CONFIG_UPDATED, items: [restoreAuditItem(record.backupPath, outcome, record.snapshotId)],
      })?.finish()
    },
  })
  try {
    if (action === "dismiss") {
      if (record.status !== "justification-required" && record.requesterId.toLowerCase() !== context.requesterId.toLowerCase()) throw new Error("Only the original requester can dismiss this request")
      dismissRestoreApproval(tenantId, record.id)
    }
    else if (action === "submit") return NextResponse.json({ outcome: capture(await restorer.submitApproval(record, body.justification)) })
    else if (completion) return NextResponse.json({ outcome: await restorer.completeApproval(record) })
    else if (action === "withdraw") {
      if (record.requesterId.toLowerCase() !== context.requesterId.toLowerCase()) throw new Error("Only the original requester can withdraw this request")
      try {
        const response = await graph("POST", "deviceManagement/operationApprovalRequests/cancelMyRequest", { id: record.id })
        if (response.status !== 204) throw new Error("Withdraw refused")
      } catch {
        const latest = await restorer.refreshApproval(record)
        throw new Error(`Intune refused to withdraw this request. Current status: ${latest.status}`)
      }
      saveRestoreApproval({ ...record, status: "cancelled" })
      capture({ success: true, path: record.backupPath, action: "unchanged", auditApprover: record.auditApprover ?? { system: "intune", requestId: record.id } })
    } else return NextResponse.json({ error: "Unknown approval action" }, { status: 400 })
    return NextResponse.json({ success: true })
  } catch (error) {
    if (completion && !completionProgress) {
      const refused = !completionDispatched || error instanceof ApprovalCompletionRefused
      const reason = error instanceof RestoreReconcileRequired ? "RECONCILE_REQUIRED" : "APPROVAL_COMPLETION_REFUSED"
      if (refused) audit?.refuse(0, { ...initialItem, outcome: "failed", reason })
      else audit?.item(0, { ...initialItem, outcome: "uncertain", reason: "WRITE_UNCONFIRMED" })
    }
    if (error instanceof ApprovalCompletionRefused) {
      return NextResponse.json({ error: error.message, code: "APPROVAL_COMPLETION_REFUSED" }, { status: 409 })
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 })
  } finally {
    audit?.finish()
    approvalLocks.delete(key)
  }
}

function approvalRow(record: RestoreApproval, canComplete: boolean) {
  return { id: record.id, label: record.label, operation: record.operation, status: record.status, approverNote: record.approverNote, expiresAt: record.expiresAt, stepNumber: record.stepNumber, totalSteps: record.totalSteps, canComplete, requesterName: record.requesterName, warning: approvalCompletionWarning(record) }
}
