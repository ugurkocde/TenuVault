import { executionMetadata } from "../../../../main/api/execution-metadata"
import { manifestView } from "../../../../main/managed-backup/broker"
import { visibleRestore } from "../../../../main/managed-backup/restore-access"
import { workloadsForFolder } from "../../../../shared/managed-access"
import { backupStoragePath } from "../../../../shared/backup-storage"
import { type NextRequest, NextResponse } from "next/server"
import { decodeXml, listBlobPages } from "~/lib/storage/list"
import { validPolicyPath } from "~/lib/policies/restore"
import { validateBackup, type SnapshotRead } from "~/lib/policies/restore-validation"
import { readOwnedBackup } from "~/lib/policies/backup-owner"
import { readAssignedGroups } from "~/lib/policies/group-restore"
import { verifiedAuditArchive } from "../../../../main/backup/audit-archive"
import { readBytesCapped } from "../../../../shared/capped-body"
import { MAX_BACKUP_ARCHIVE_BYTES } from "../../../../shared/constants"
import { AUDIT_ARCHIVE_FILE } from "../../../../shared/intune/audit-archive"
import type { Item } from "../../../../shared/intune/registry"

const blobUrl = (storageAccountName: string, name: string) => `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`
const storageHeaders = (storageToken: string) => ({ "x-ms-version": "2021-12-02", Authorization: `Bearer ${storageToken}` })

async function storageToken(tenantId: string, appId: string, clientSecret: string): Promise<string> {
  const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: appId, client_secret: clientSecret, scope: "https://storage.azure.com/.default", grant_type: "client_credentials" }),
  })
  if (!response.ok) throw new Error("Failed to get access token")
  return ((await response.json()) as { access_token: string }).access_token
}

/**
 * Restore dry run: validates a whole backup end to end without changing anything:
 *   POST /api/restore-validate { tenantId, appId, clientSecret, storageAccountName, backupId }
 * Only reads backup storage. It never requests a Microsoft Graph token, never writes to the
 * tenant and never creates a change set, so it is not a tenant write and needs no disclaimer.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const { tenantId, appId, clientSecret, storageAccountName, backupId } = body as {
    tenantId?: string; appId?: string; clientSecret?: string; storageAccountName?: string; backupId?: string
  }
  if (!tenantId || !appId || !clientSecret || !storageAccountName || !backupId || !/^[a-zA-Z0-9_-]+$/.test(backupId)) {
    return NextResponse.json({ error: "Missing required parameters" }, { status: 400 })
  }

  try {
    const token = await storageToken(tenantId, appId, clientSecret)

    const readBlob = (name: string) => fetch(blobUrl(storageAccountName, name), { headers: storageHeaders(token) })
    const owned = await readOwnedBackup(readBlob, backupId, tenantId)
    if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
    const allowed = executionMetadata.getStore()?.restoreWorkloads
    const metadata = allowed && allowed.length < 2 && owned.metadata
      ? JSON.parse(manifestView(owned.metadata, { "history.read": [...allowed], restore: [...allowed] }, Buffer.alloc(0)).toString())
      : owned.metadata
    const listedPaths: string[] = []
    if (metadata?.LargeItems || owned.shared) {
      for (const [key, value] of Object.entries(metadata.Items ?? {})) {
        const path = `${backupId}/${key.split('/')[0]}/${(value as { file: string }).file}`
        if (validPolicyPath(path, backupId) && visibleRestore(workloadsForFolder(path.split("/")[1]!))) listedPaths.push(path)
      }
    } else {
      const listUrl = `https://${storageAccountName}.blob.core.windows.net/intune-backups?restype=container&comp=list&prefix=${encodeURIComponent(`${backupId}/`)}`
      const xml = await listBlobPages(listUrl, token)
      for (const match of xml.matchAll(/<Blob>[\s\S]*?<Name>(.*?)<\/Name>[\s\S]*?<\/Blob>/g)) {
        const name = decodeXml(match[1] ?? "")
        if (validPolicyPath(name, backupId) && visibleRestore(workloadsForFolder(name.split("/")[1]!))) listedPaths.push(name)
      }
    }

    const readSnapshot = async (path: string): Promise<SnapshotRead> => {
      let response: Response
      try {
        response = await readBlob(path)
      } catch (error) {
        return { ok: false, error: `The backup file could not be read: ${error instanceof Error ? error.message : String(error)}` }
      }
      if (!response.ok) return { ok: false, error: "The backup file could not be read." }
      try {
        const snapshot = (await response.json()) as Item
        if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return { ok: false, error: "The backup file is not a policy object." }
        return { ok: true, snapshot }
      } catch {
        return { ok: false, error: "The backup file could not be parsed. It may be damaged." }
      }
    }

    const report = await validateBackup({ backupId, metadata, listedPaths, readSnapshot })
    try {
      await readAssignedGroups(readBlob, backupId, metadata)
    } catch (error) {
      const detail = error instanceof Error ? error.message : "The assigned groups file could not be verified."
      report.ok = false
      report.manifest = { ok: false, detail: report.manifest.ok ? detail : `${report.manifest.detail} ${detail}` }
    }
    if (metadata?.AuditArchive !== undefined) {
      let detail = "The saved Intune audit events could not be read. Validate the backup again later. This does not affect restoring policies."
      try {
        const file = await readBlob(`${backupId}/${AUDIT_ARCHIVE_FILE}`)
        const bytes = file.ok ? await readBytesCapped(file, MAX_BACKUP_ARCHIVE_BYTES) : null
        if (file.ok && bytes === null) {
          detail = "The Intune audit archive reached its size limit."
        } else if (bytes !== null || file.status === 404) {
          detail = "The saved Intune audit events are missing or were changed after the backup. This does not affect restoring policies."
        }
        verifiedAuditArchive(bytes && Buffer.from(bytes), metadata.AuditArchive)
      } catch {
        report.ok = false
        report.manifest = { ok: false, detail: report.manifest.ok ? detail : `${report.manifest.detail} ${detail}` }
      }
    }
    return NextResponse.json(report)
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "The backup validation failed." }, { status: 500 })
  }
}
