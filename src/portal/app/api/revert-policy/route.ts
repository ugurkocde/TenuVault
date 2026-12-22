import { identityRestoreBlocker } from "~/lib/policies/identity-order"
import { backupStoragePath } from "../../../../shared/backup-storage"
import { randomUUID } from "node:crypto"
import { beginRestoreAudit, recordRestorePreparationFailure, restoreAuditItem } from "~/lib/audit/restore"
import { AuditEventType } from "~/lib/audit/types"
import { readOwnedBackup, UNTAGGED_BACKUP } from "~/lib/policies/backup-owner"
import { checkRestoreManifest, verifySnapshot } from "~/lib/policies/backup-manifest"
import { backupOnlyRestoreMessage } from "../../../../shared/intune/restore-availability"
import { grantedPermissions } from "../../../../shared/services/token"
import { validPolicyPath } from "~/lib/policies/restore"
import { isGraphId, isGuid } from "../../../../shared/security"
import { graphCaller, Restorer, type RestoreOutcome } from "~/lib/policies/graph-restore"
import { readLegacyRevertHistory, revertHistoryPath } from "~/lib/policies/revert-history"
import { type NextRequest, NextResponse } from "next/server"
interface RevertPolicyRequest {
  guardedRunId?: string
  tenantId: string
  appId: string
  clientSecret: string
  storageAccountName: string
  action: "revert" | "restore"
  policyId: string
  policyType: string
  backupPath: string // Path to the backup file containing the desired version
  originalName?: string
  fromBackup?: string // Backup timestamp where change was detected
  toBackup?: string // Backup timestamp with the change
  changes?: Array<{
    field: string
    oldValue: any
    newValue: any
  }>
}

interface RevertMetadata {
  timestamp: string
  action: "revert" | "restore"
  fromBackup: string
  toBackup?: string
  policyName: string
  policyType: string
  changesReverted?: Array<{
    field: string
    oldValue: any
    revertedTo: any
  }>
  newPolicyId?: string // For restore action
  status: "success" | "failed"
  errorMessage?: string
}

export async function POST(request: NextRequest) {
  let body: RevertPolicyRequest | null = null;
  let preparationFailed: (() => void) | undefined
  
  try {
    body = await request.json() as RevertPolicyRequest
    
    if (!body) {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      )
    }
    
    const { 
      tenantId, 
      appId, 
      clientSecret,
      storageAccountName,
      action,
      policyId,
      policyType,
      backupPath,
      originalName
    } = body

    if (!tenantId || !appId || !clientSecret || !storageAccountName || !action || !policyId || !policyType || !backupPath) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }

    // The revert history is kept per tenant ID, so refuse anything else before changing the tenant.
    if (!isGuid(tenantId)) {
      return NextResponse.json({ error: 'Invalid tenant ID' }, { status: 400 })
    }
    if (action !== 'restore' && action !== 'revert') {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    if (!isGraphId(policyId)) {
      return NextResponse.json({ error: 'Invalid policy ID' }, { status: 400 })
    }
    if (!validPolicyPath(backupPath, backupPath.split('/')[0] ?? '')) {
      return NextResponse.json({ error: 'Invalid policy backup path' }, { status: 400 })
    }

    const [backupId = '', folder = ''] = backupPath.split('/')
    const backupOnly = backupOnlyRestoreMessage(folder)
    if (backupOnly) return NextResponse.json({ error: backupOnly }, { status: 422 })
    const operationId = randomUUID()
    const auditAction = action === "revert" ? "Revert policy to the backed-up version in place" : "Restore policy as an unassigned copy"
    let auditToken: string | undefined
    preparationFailed = () => {
      void recordRestorePreparationFailure({
        destination: tenantId, graphToken: auditToken, sourceBackupId: backupId,
        operationId, runId: operationId, action: auditAction,
      }).catch(() => console.warn("[audit] Restore preparation failure could not be recorded"))
    }

    const blocker = await identityRestoreBlocker(tenantId)
    if (blocker) return NextResponse.json({ error: blocker }, { status: 409 })

    // Get access tokens for both Azure Storage and Microsoft Graph
    const [storageToken, graphToken] = await Promise.all([
      getAccessToken(tenantId, appId, clientSecret, "https://storage.azure.com/.default"),
      getAccessToken(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default")
    ])
    auditToken = graphToken

    // A shared container can hold other tenants' backups; never restore from one of those. Revert
    // and recreate change the live policy, so they need a backup that names this tenant.
    const owned = await readOwnedBackup((name) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, {
      headers: { 'x-ms-version': '2021-12-02', 'Authorization': `Bearer ${storageToken}` },
    }), backupId, tenantId, storageAccountName)
    if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
    if (action === "revert" && !owned.owned) return NextResponse.json({ error: UNTAGGED_BACKUP }, { status: 400 })
    // The same manifest checks as a restore: the file must be listed and the backup complete for it.
    const checked = checkRestoreManifest(owned.metadata, backupId, [backupPath], false)
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })

    // Fetch the policy content from the backup
    const policyUrl = `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(backupPath)}`
    
    const backupResponse = await fetch(policyUrl, {
      headers: {
        'x-ms-version': '2021-12-02',
        'Authorization': `Bearer ${storageToken}`,
      },
    })

    if (!backupResponse.ok) {
      const errorText = await backupResponse.text()
      // Provide more specific error messages
      if (backupResponse.status === 404) {
        return NextResponse.json(
          { error: "Policy backup file not found" },
          { status: 404 }
        )
      }
      
      if (backupResponse.status === 403 || errorText.includes("AuthorizationPermissionMismatch")) {
        return NextResponse.json(
          { error: "Storage access denied. Please check app permissions." },
          { status: 403 }
        )
      }
      
      return NextResponse.json(
        { error: `Failed to fetch policy from backup: ${backupResponse.statusText}` },
        { status: 500 }
      )
    }

    const policyContent = await backupResponse.json()
    if (action === "revert" && policyContent.id !== policyId) return NextResponse.json({ error: "The backup snapshot does not belong to the selected policy" }, { status: 400 })
    try { verifySnapshot(policyContent, checked.manifest?.get(backupPath)) }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 }) }
    
    // Restore creates an unassigned copy; revert puts the existing policy back to the backed-up version.
    preparationFailed = undefined
    const audit = beginRestoreAudit({
      destination: tenantId, graphToken, sourceBackupId: backupId, operationId,
      action: auditAction,
      eventType: action === "revert" ? AuditEventType.POLICY_REVERTED : AuditEventType.POLICY_RESTORED,
      items: [restoreAuditItem(backupPath, undefined, policyContent.id)],
    })
    audit?.started(0)
    let outcome: RestoreOutcome
    try {
      outcome = await new Restorer(graphCaller(graphToken, fetch, { tenant: tenantId, refreshToken: () => getAccessToken(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default", true) }), { identityOrigin: "drift", guardedRunId: body.guardedRunId, mode: action === 'revert' ? 'replace' : 'copy', assignments: false, granted: grantedPermissions(graphToken), clientId: appId, operationId,
        auditProgress: result => audit?.item(0, restoreAuditItem(backupPath, result, policyContent.id)) })
        .restore(backupPath, policyContent)
      audit?.item(0, restoreAuditItem(backupPath, outcome, policyContent.id))
    } finally { audit?.finish() }
    const result = { success: outcome.success, error: outcome.error, policyId: outcome.policyId }

    if (!result.success) {
      // Write failed metadata
      await writeRevertMetadata(
        storageAccountName,
        storageToken,
        tenantId,
        policyId,
        {
          timestamp: new Date().toISOString(),
          action,
          fromBackup: body.fromBackup || backupPath,
          toBackup: body.toBackup,
          policyName: originalName || policyContent.displayName,
          policyType,
          status: "failed",
          errorMessage: result.error
        }
      )
      
      return NextResponse.json(
        { error: result.error || "Failed to apply policy changes", policyId: outcome.policyId, partial: outcome.partial, retryable: false },
        { status: 500 }
      )
    }

    // Write success metadata
    const metadata: RevertMetadata = {
      timestamp: new Date().toISOString(),
      action,
      fromBackup: body.fromBackup || backupPath,
      toBackup: body.toBackup,
      policyName: originalName || policyContent.displayName,
      policyType,
      status: "success"
    }
    
    if (body.action === "revert" && body.changes) {
      metadata.changesReverted = body.changes.map(change => ({
        field: change.field,
        oldValue: change.newValue, // The "new" value is what we're reverting FROM
        revertedTo: change.oldValue // The "old" value is what we're reverting TO
      }))
    }
    
    if (action === "restore") {
      metadata.newPolicyId = result.policyId
    }
    
    await writeRevertMetadata(storageAccountName, storageToken, tenantId, policyId, metadata)

    return NextResponse.json({
      success: true,
      message: action === 'revert' ? "The policy was put back to the backed-up version." : "Created an unassigned restored copy. The original policy is unchanged.",
      policyId: result.policyId
    })

  } catch {
    console.error("Revert policy could not finish")
    
    return NextResponse.json(
      { error: "Internal server error while reverting policy" },
      { status: 500 }
    )
  } finally {
    preparationFailed?.()
  }
}

async function getAccessToken(tenantId: string, appId: string, clientSecret: string, scope: string, forceRefresh = false): Promise<string> {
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
        scope,
        force_refresh: String(forceRefresh), grant_type: "client_credentials",
      }),
    }
  )

  if (!tokenResponse.ok) {
    throw new Error("Failed to authenticate")
  }

  const tokenData = await tokenResponse.json()
  return tokenData.access_token
}

/** Reads and conditional writes of the revert history before giving up on concurrent writers. */
const REVERT_HISTORY_ATTEMPTS = 5

async function writeRevertMetadata(
  storageAccountName: string,
  accessToken: string,
  tenantId: string,
  policyId: string,
  metadata: RevertMetadata
): Promise<void> {
  // Each tenant keeps its own history: a container can be shared by several tenants.
  const metadataPath = revertHistoryPath(tenantId)
  if (!metadataPath) {
    console.error("Invalid tenant ID; not recording revert history")
    return
  }
  const blobUrl = (name: string) => `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`
  const metadataUrl = blobUrl(metadataPath)

  try {
    // Each attempt reads the history and writes it back only if nobody changed it
    // in between (If-Match, or If-None-Match for a new file); a 412 starts over.
    let putResponse: Response | undefined
    for (let attempt = 0; attempt < REVERT_HISTORY_ATTEMPTS; attempt++) {
      const getResponse = await fetch(metadataUrl, {
        headers: {
          'x-ms-version': '2021-12-02',
          'x-ms-date': new Date().toUTCString(),
          'Authorization': `Bearer ${accessToken}`,
        },
      })

      let existingData: { reverts: { [key: string]: RevertMetadata[] } } = { reverts: {} }
      const etag = getResponse.ok ? getResponse.headers.get('etag') : null
      if (getResponse.ok) {
        try {
          existingData = await getResponse.json()
        } catch {
          // Never replace a history we could not read with one holding only this entry.
          console.error("Revert history is not valid JSON; leaving it unchanged")
          return
        }
        if (!etag) {
          console.error("Revert history has no ETag; leaving it unchanged")
          return
        }
      } else if (getResponse.status !== 404) {
        // Only a missing file starts a new history. Any other failure would erase it.
        console.error("blob_request_failed", "revert history", getResponse.status)
        return
      } else {
        // A new history starts with this tenant's entries from the old shared file, which stays as it is.
        try {
          existingData = await readLegacyRevertHistory((name) => fetch(blobUrl(name), {
            headers: { 'x-ms-version': '2021-12-02', 'Authorization': `Bearer ${accessToken}` },
          }), tenantId) as typeof existingData
        } catch (error) {
          // Starting without them would hide those entries from this tenant for good.
          console.error("Failed to read the legacy revert history:", error)
          return
        }
      }

      // Ensure structure exists
      if (!existingData.reverts) {
        existingData.reverts = {}
      }

      // Add new metadata entry
      if (!existingData.reverts[policyId]) {
        existingData.reverts[policyId] = []
      }

      existingData.reverts[policyId].push(metadata)

      // Write back to storage
      putResponse = await fetch(metadataUrl, {
        method: 'PUT',
        headers: {
          'x-ms-version': '2021-12-02',
          'x-ms-date': new Date().toUTCString(),
          'Authorization': `Bearer ${accessToken}`,
          'x-ms-blob-type': 'BlockBlob',
          'Content-Type': 'application/json',
          'x-ms-blob-content-type': 'application/json',
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
        },
        body: JSON.stringify(existingData, null, 2),
      })
      // 412: another revert wrote the history first (409 when both created it). Read it again.
      if (putResponse.status !== 412 && putResponse.status !== 409) break
    }

    if (!putResponse) return
    if (!putResponse.ok) {
      console.error("Failed to write revert metadata:", putResponse.status)
      
      // If it's a permission error, try to store locally or in a different way
      if (putResponse.status === 403) {
        console.warn("No write permission for metadata. The revert was successful but metadata tracking is unavailable.")
        console.log("To enable metadata tracking, ensure the service principal has 'Storage Blob Data Contributor' role on the storage account.")
        
        // Optional: Store metadata in local storage or session storage as fallback
        // This would only work for the current session but better than nothing
        if (typeof window !== 'undefined' && window.localStorage) {
          try {
            const localMetadata = JSON.parse(localStorage.getItem('revert-metadata') || '{}')
            if (!localMetadata[policyId]) localMetadata[policyId] = []
            localMetadata[policyId].push(metadata)
            localStorage.setItem('revert-metadata', JSON.stringify(localMetadata))
            console.log("Stored revert metadata locally as fallback")
          } catch (e) {
            console.error("Failed to store metadata locally:", e)
          }
        }
      }
    } else {
      console.log("Successfully wrote revert metadata for policy:", policyId)
    }
  } catch (error) {
    console.error("Error writing revert metadata:", error)
    // Don't throw - we don't want metadata writing to fail the entire operation
  }
}
