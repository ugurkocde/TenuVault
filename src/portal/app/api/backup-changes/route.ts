import { ACCESS_ERRORS, historyVerificationFailed } from "../../../../shared/managed-access"
import { executionMetadata } from "../../../../main/api/execution-metadata"
import { LOCAL_STORAGE_PREFIX } from "../../../../shared/constants"
import { backupStoragePath, isLargeBackup, LARGE_BACKUP_CONTAINER, LARGE_STORAGE_UNAVAILABLE, LOCAL_BACKUP_ACCESS_DENIED } from "../../../../shared/backup-storage"
import { backupFoldersIn, isFailedItemBackup, parseBackupName } from "../../../../shared/intune/backup-names"
import { type NextRequest, NextResponse } from "next/server"
import { listLargeBackupPages, listOrdinaryBackupPages } from "~/lib/storage/list"
import { typeForFolder } from "../../../../shared/intune/registry"
import { backupChangeSearch, comparable, type BackupFingerprint } from "../../../../shared/intune/backup-changes"
import { serviceComparison } from "../../../../shared/redaction"
import { compareObjects } from "../detect-drifts/route"
import { withoutUnreadAssignments } from "../../../../shared/intune/read"
import { readOwnedBackup } from "~/lib/policies/backup-owner"

/** Changed items that also get a field by field comparison; the rest are listed without one. */
const MAX_DETAILED = 100
const MAX_BASELINE_READS = 300
const BACKUP_ID = /^backup-(?:large-)?\d{4}-\d{2}-\d{2}-\d{6}$/

/**
 * What changed in the tenant between a backup and the newest older backup it can be compared with:
 *   POST /api/backup-changes { tenantId, appId, clientSecret, storageAccountName, backupId }
 * Only types both backups hold are compared.
 */
export async function POST(request: NextRequest) {
  const mcp = executionMetadata.getStore()?.trigger === "mcp"
  const body = await request.json().catch(() => ({}))
  const { tenantId, appId, clientSecret, storageAccountName, backupId } = body as Record<string, string | undefined>
  const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
  if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName || !backupId || !BACKUP_ID.test(backupId)) {
    return NextResponse.json({ error: "Missing required parameters" }, { status: 400 })
  }

  const tokenResponse = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: appId ?? "", client_secret: clientSecret ?? "", scope: "https://storage.azure.com/.default", grant_type: "client_credentials" }),
  })
  if (local && tokenResponse.status === 403) return NextResponse.json({ error: LOCAL_BACKUP_ACCESS_DENIED }, { status: 403 })
  if (!tokenResponse.ok) return NextResponse.json({ error: "Failed to authenticate with Azure", details: await tokenResponse.text() }, { status: 401 })
  const accessToken = (await tokenResponse.json()).access_token as string

  const container = `https://${storageAccountName}.blob.core.windows.net/intune-backups`
  const read = async (path: string) => {
    const response = await fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(path)}`, {
      headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${accessToken}` },
    })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Backup storage returned ${response.status}. Check storage access and retry.`)
    return response.json()
  }

  try {
    const readBlob = (name: string) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, {
      headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${accessToken}` },
    })
    const owned = await readOwnedBackup(readBlob, backupId, tenantId, mcp ? storageAccountName : undefined)
    if (!owned.ok) return NextResponse.json({ error: isLargeBackup(backupId) ? `${LARGE_STORAGE_UNAVAILABLE} ${owned.error}` : owned.error }, { status: owned.status })
    if (mcp && !owned.owned) return NextResponse.json({ error: "The backup does not identify this tenant." }, { status: 403 })
    const current = owned.metadata as BackupFingerprint | null
    if (!current || !comparable(current)) {
      return NextResponse.json({ error: "This backup was made by an older version of TenuVault or did not finish, so its changes cannot be listed.", code: "NOT_COMPARABLE" }, { status: 409 })
    }

    const warnings: string[] = []
    const listing = await listOrdinaryBackupPages(`${container}?restype=container&comp=list&prefix=backup-&delimiter=/`, accessToken)
    const largeListing = await listLargeBackupPages(`https://${storageAccountName}.blob.core.windows.net/${LARGE_BACKUP_CONTAINER}?restype=container&comp=list&prefix=backup-large-&delimiter=/`, accessToken, warnings)
    const older = backupFoldersIn(listing + largeListing)
      .filter(candidate => !isFailedItemBackup(candidate.name) && isLargeBackup(candidate.name) === isLargeBackup(backupId) && candidate.timestamp < parseBackupName(backupId)!.timestamp)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .map(candidate => candidate.name)

    const search = backupChangeSearch(current)
    // Bound storage reads even when a candidate's ownership or completeness cannot be verified.
    for (const id of older.slice(0, MAX_BASELINE_READS)) {
      // A shared container also holds other tenants' backups; only this tenant's are compared,
      // placed as the backup list places them. A backup that cannot be placed is skipped.
      const candidate = await readOwnedBackup(readBlob, id, tenantId, mcp ? storageAccountName : undefined)
      const metadata = candidate.ok && (!mcp || candidate.owned) ? candidate.metadata as BackupFingerprint | null : null
      if (metadata && comparable(metadata) && search.add({ id, metadata })) break
    }
    const { changes, redacted, comparedWith, baselineByFolder, unknownTypes, legacyReadFailure } = search.result()
    if (mcp) {
      return NextResponse.json({ backupId, comparedWith, baselineByFolder, warnings, unknownTypes, legacyReadFailure })
    }
    if (!comparedWith) {
      return NextResponse.json({ backupId, comparedWith: null, changes: [], warnings })
    }

    let detailed = 0
    const compared = await Promise.all(
      changes.map(async (change) => {
        const type = typeForFolder(change.folder)
        const name = (change.file ?? "").replace(/\.json$/, "")
        const base = { ...change, name, typeLabel: type?.label ?? change.folder, area: type?.area ?? "Other" }
        if (change.change !== "modified") return base
        const hidden = redacted.has(change.folder)
        if (hidden && !warnings.includes("Redacted values were not compared.")) warnings.push("Redacted values were not compared.")
        if (detailed++ >= MAX_DETAILED) return hidden ? null : base
        const checked = async (path: string) => {
          try { return await read(path) }
          catch (error) {
            if (!historyVerificationFailed(error)) throw error
            warnings.push(path + ": " + ACCESS_ERRORS.unverified)
            return undefined
          }
        }
        const [before, after] = await Promise.all([
          checked(`${baselineByFolder[change.folder]}/${change.folder}/${change.previousFile}`),
          checked(`${backupId}/${change.folder}/${change.file}`),
        ])
        if (before === undefined || after === undefined) return null
        if (!before || !after) return hidden ? null : base
        // Field level changes, capped so one large policy does not flood the response.
        const fields = compareObjects(...serviceComparison(hidden, ...withoutUnreadAssignments(type, before, after))).slice(0, 50)
        if (hidden && !fields.length) return null
        return { ...base, fields }
      }),
    )
    const items = compared.filter(row => row !== null)
    const order = { removed: 0, modified: 1, added: 2 }
    items.sort((a, b) => order[a.change] - order[b.change] || a.typeLabel.localeCompare(b.typeLabel) || a.name.localeCompare(b.name))
    return NextResponse.json({ backupId, comparedWith, baselineByFolder, changes: items, warnings, ...(unknownTypes.length ? { unknownTypes } : {}), ...(legacyReadFailure ? { legacyReadFailure } : {}) })
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Changes could not be listed." }, { status: 500 })
  }
}
