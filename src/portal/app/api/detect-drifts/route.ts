import { backupStoragePath, isLargeBackup, LARGE_BACKUP_CONTAINER, LARGE_STORAGE_UNAVAILABLE } from "../../../../shared/backup-storage"
import { matchingCompanions, completeHalf } from "../../../../shared/backup-companion"
import { largeIndexes } from "../../../../shared/large-backup"
import { BlobListError, decodeXml, listBlobPages, listLargeBackupPages, listOrdinaryBackupPages } from "~/lib/storage/list"
import { typeForFolder, type Item } from "../../../../shared/intune/registry"
import { restoreCapabilities } from "../../../../shared/intune/restore-plan"
import { complianceSettingLabel, complianceSettingValue } from "../../../../shared/intune/compliance-settings"
import { assignmentsUnread, withoutUnreadAssignments } from "../../../../shared/intune/read"
import { roleAssignmentSnapshot, withoutTokenSync } from "../../../../shared/intune/compare"
import { comparisonCoverage } from "../../../../shared/intune/backup-read-coverage"
import { itemsOf, sameItem, type BackupFingerprint, type BackupItems } from "../../../../shared/intune/backup-changes"
import { isLegacyOtherTenantError, isLegacySealedError } from "../../../../shared/legacy-sealed"
import { oversizedOwnershipFile, resolveBackupOwnership, type OwnershipFile } from "../../../../shared/backup-ownership"
import { readJsonCapped } from "../../../../shared/capped-body"
import { LOCAL_STORAGE_PREFIX, MAX_BACKUP_ARCHIVE_BYTES } from "../../../../shared/constants"
import { backupRef, DriftPairError, selectBackupPair, summarizeDrifts, type BackupMetadata, type Drift, type DriftChange, type DriftResult, type DriftScanProgress, type DriftWarning, type SelectedBackup } from "../../../../shared/intune/drift"
import { CANCELLED_HEADER, driftScanHooks, type DriftScanHooks } from "~/lib/drift/scan-hooks"
import { mapLimit } from "../../../../shared/map-limit"
import { fromService, readManifest } from "../../../../shared/history-response"
import { ACCESS_ERRORS, historyTransportFailed } from "../../../../shared/managed-access"
import { serviceComparison } from "../../../../shared/redaction"
import { REDACTED, redactEncryptedValues, redactSecrets } from "../../../../shared/compliance/export"
import { backupFoldersIn, isBackupName } from "../../../../shared/intune/backup-names"
import { definitionIdsIn } from "../../../../shared/intune/drift-format"
import { graphCaller } from "~/lib/policies/graph-restore"
import { resolveSettingNames } from "../../../../main/settings-catalog/names"
import { type NextRequest, NextResponse } from "next/server"

interface PolicyFile {
  shared?: boolean
  name: string
  url: string
  lastModified: string
  size: number
}

interface PolicyContent {
  id: string
  displayName: string
  lastModifiedDateTime?: string
  createdDateTime?: string
  [key: string]: any
}

export async function POST(request: NextRequest) {
  let hooks: DriftScanHooks | undefined
  try {
    const body = await request.json()
    const { 
      tenantId, 
      appId, 
      clientSecret,
      storageAccountName,
      backupLimit,
      baseline,
      comparison,
    } = body
    // Change reports document added and deleted items setting by setting; the drift page does not.
    const documentItems = body.documentItems === true

    const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }

    // A background scan (see ~/lib/drift/scan-hooks) follows the progress and can cancel it.
    hooks = driftScanHooks(body.scanId, tenantId)
    const signal = hooks?.signal
    const report = (progress: DriftScanProgress) => hooks?.onProgress(progress)
    report({ phase: "checking", detail: "Checking the backups", done: 0, total: 0 })

    // Get access token for Azure Storage
    const tokenResponse = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: appId ?? "",
          client_secret: clientSecret ?? "",
          scope: "https://storage.azure.com/.default",
          grant_type: "client_credentials",
        }),
      }
    )

    if (!tokenResponse.ok) {
      return NextResponse.json(
        { error: "Failed to authenticate with Azure" },
        { status: 401 }
      )
    }

    const tokenData = await tokenResponse.json()
    const accessToken = tokenData.access_token
    signal?.throwIfAborted()

    // Using delimiter=/ to get folder prefixes instead of all blobs
    const listUrl = `https://${storageAccountName}.blob.core.windows.net/intune-backups?restype=container&comp=list&delimiter=/`
    const discoveryWarnings: string[] = []
    const ordinaryText = await listOrdinaryBackupPages(listUrl, accessToken, signal)
    const largeText = baseline && comparison && !isLargeBackup(baseline) && !isLargeBackup(comparison) ? "" : await listLargeBackupPages(`https://${storageAccountName}.blob.core.windows.net/${LARGE_BACKUP_CONTAINER}?restype=container&comp=list&prefix=backup-large-&delimiter=/`, accessToken, discoveryWarnings, signal)
    const listText = ordinaryText + largeText
    const backupFolders = parseBackupFolders(listText)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    // done counts the steps taken: the backups listed, then each metadata.json read.
    let checked = 1
    report({ phase: "checking", detail: `Checking the backups: ${backupFolders.length} found`, done: checked, total: 0 })

    // Incomplete snapshots are missing policies and would report them as deleted, and a running
    // backup has no metadata yet, so the default pair skips both (see selectBackupPair).
    const serviceBackups = new Set<string>()
    const readFile = async (name: string, file: string): Promise<OwnershipFile> => {
      let response: Response
      try {
        response = await fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(`${name}/${file}`)}`, { headers: { 'x-ms-version': '2021-12-02', Authorization: `Bearer ${accessToken}` }, signal })
      } catch (error) {
        // An older encrypted backup without its key, or another tenant's, cannot be opened here.
        if (error instanceof Error && error.name === 'FetchApplicationError') return { kind: 'unreadable', error }
        throw error
      }
      if (response.status === 404) return { kind: 'missing' }
      // The service can also be unable to open the ownership marker for the
      // same folder. Skip that candidate without claiming it was deleted.
      if (response.status === 409 && fromService(response)) {
        return { kind: "unreadable", error: new Error(ACCESS_ERRORS.unverified) }
      }
      // A backup on this device that damaged files made unavailable is skipped like one without a manifest.
      if (file === 'metadata.json' && response.status === 409 && ['BackupUnavailable', 'InventoryIncomplete'].includes(response.headers.get('x-ms-error-code') ?? '')) return { kind: 'missing' }
      if (!response.ok) {
        if (isLargeBackup(name)) {
          const message = `${LARGE_STORAGE_UNAVAILABLE} Storage returned ${response.status}.`
          if (!discoveryWarnings.includes(message)) discoveryWarnings.push(message)
          return { kind: 'unreadable', error: new Error(message) }
        }
        throw new Error(`Cannot verify that the backups are complete (${response.status}). Check storage access and retry.`)
      }
      const body = await readJsonCapped(response, MAX_BACKUP_ARCHIVE_BYTES)
      if (body.kind === 'oversized') return { kind: 'unreadable', error: new Error(oversizedOwnershipFile(file)) }
      if (file === "metadata.json" && body.kind === "json") {
        readManifest(response, body.value)
        if (fromService(response)) serviceBackups.add(name)
      }
      return body.kind === 'json' ? { kind: 'found', value: body.value } : { kind: 'unreadable', error: new Error(`${file} is not valid JSON`) }
    }
    const unreadableBackup = (name: string, error: unknown) => new DriftPairError(
      isLegacySealedError(error) ? (error as Error).message : `Backup ${name} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      "BACKUP_UNREADABLE",
      409,
    )
    // Ownership comes from the shared resolver (shared/backup-ownership.ts), as for restore and
    // retention: the pair rules see the tenant it found, also when only the marker names it.
    const loadMetadata = async (name: string): Promise<BackupMetadata | null> => {
      const { manifest, owner } = await resolveBackupOwnership((file) => readFile(name, file), tenantId)
      checked++
      report({ phase: "checking", detail: `Checking the backups: ${checked - 1} read`, done: checked, total: 0 })
      // Known foreign ownership wins over a missing or unreadable manifest: another tenant's backup is
      // refused as such, as restore refuses it, also when only its marker or a legacy seal says so.
      const foreign = owner.kind === 'other'
        || (manifest.kind === 'unreadable' && isLegacyOtherTenantError(manifest.error))
        || (owner.kind === 'unreadable' && isLegacyOtherTenantError(owner.error))
      if (foreign) throw new DriftPairError(`Backup ${name} belongs to another tenant.`, "BACKUP_OTHER_TENANT", 403)
      if (manifest.kind === 'missing') return null
      if (manifest.kind === 'unreadable') throw unreadableBackup(name, manifest.error)
      if (owner.kind === 'unreadable') throw unreadableBackup(name, owner.error)
      return manifest.metadata as BackupMetadata
    }
    // Another tenant's backup, and one that cannot be opened here (an older encrypted one without its
    // key, damaged JSON or a damaged marker), is skipped when TenuVault picks the pair; a chosen one fails.
    const unopened = (error: unknown) => error instanceof DriftPairError && (error.code === 'BACKUP_UNREADABLE' || error.code === 'BACKUP_OTHER_TENANT')
    const pair = await selectBackupPair({ folders: backupFolders, tenantId, baseline, comparison, categoryBaselines: true, limit: typeof backupLimit === "number" && backupLimit > 0 ? backupLimit : undefined, load: loadMetadata, unopened, signal })
    const newerBackup = pair.comparison
    const olderBackup = pair.baseline

    const coverage = pair.categories ?? comparisonCoverage(olderBackup.metadata, newerBackup.metadata)
    const groups = pair.categories?.groups ?? [{
      baseline: olderBackup,
      folders: [...comparisonCoverage(olderBackup.metadata, newerBackup.metadata).shared],
    }]
    const largeFolders = [...new Set([olderBackup, newerBackup, ...groups.map(group => group.baseline)]
      .flatMap(backup => Object.keys(largeIndexes(backup.metadata))))]
    let listed = 0
    const total = groups.length + 1
    const listing = () => report({ phase: "listing", detail: `Listing the backed-up policies: ${listed} of ${total} backups`, done: listed, total })
    listing()
    const list = async ({ name: backup, metadata }: SelectedBackup, folders: string[]) => {
      if (!folders.length) return []
      const files = serviceBackups.has(backup) ? manifestPolicies(storageAccountName, backup, metadata, folders) :
        largeFolders.length ? (await Promise.all(folders.map(folder => fetchPolicyFiles(storageAccountName, backup, accessToken, [folder], signal, folder)))).flat() : await fetchPolicyFiles(storageAccountName, backup, accessToken, folders, signal)
      listed++
      listing()
      return files
    }
    const shared = groups.flatMap(group => group.folders).filter(folder => !largeFolders.includes(folder))
    const [newerPolicies, ...olderPolicies] = await Promise.all([
      list(newerBackup, shared),
      ...groups.map(group => list(group.baseline, group.folders.filter(folder => !largeFolders.includes(folder)))),
    ])
    const drifts: Drift[] = []
    // The result is one scan even when each category has a different baseline.
    let driftId = Date.now()
    const warnings: DriftWarning[] = []
    const stats = { compared: 0, unchanged: 0 }
    for (const [index, group] of groups.entries()) {
      const folders = new Set(group.folders.filter(folder => !largeFolders.includes(folder)))
      const current = newerPolicies.filter(file => {
        const folder = file.name.split("/")[1]
        return folders.has(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder!)
      })
      const result = await detectDrifts(current, olderPolicies[index]!, newerBackup, group.baseline, accessToken, { signal, report, folders, documentItems })
      for (const drift of result.drifts) drifts.push({ id: `drift-${driftId++}`, ...drift })
      warnings.push(...result.warnings)
      stats.compared += result.stats.compared
      stats.unchanged += result.stats.unchanged
    }
    warnings.push(...discoveryWarnings.map(message => ({ file: "", backup: "", message })))
    signal?.throwIfAborted()
    
    // Fetch revert metadata for all drift policy IDs
    const policyIds = drifts.map(d => d.configId).filter(id => id)
    if (policyIds.length > 0) {
      report({ phase: "history", detail: "Checking the revert history", done: stats.compared, total: stats.compared })
      try {
        const metadataResponse = await fetch(
          `${request.nextUrl.origin}/api/revert-metadata`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              tenantId,
              appId,
              clientSecret,
              storageAccountName,
              policyIds
            }),
            signal,
          }
        )
        
        if (metadataResponse.ok) {
          const metadataData = await metadataResponse.json()
          
          // Add revert history to drifts and check for revert drifts
          drifts.forEach(drift => {
            const revertHistory = metadataData.reverts?.[drift.configId]
            if (revertHistory && revertHistory.length > 0) {
              // Filter to only successful reverts
              const successfulReverts = revertHistory
                .filter((r: any) => r.status === "success" && r.action === "revert")
              
              if (successfulReverts.length > 0) {
                // Add revert history
                drift.revertHistory = successfulReverts.map((r: any) => ({
                  timestamp: r.timestamp,
                  action: r.action
                }))
                drift.lastRevertedAt = successfulReverts[successfulReverts.length - 1].timestamp
                
                // Check if this drift is the result of a recent revert
                const recentReverts = successfulReverts.filter((r: any) => {
                  const revertTime = new Date(r.timestamp).getTime()
                  const fromBackupTime = new Date(drift.fromBackupTimestamp ?? "").getTime()
                  const toBackupTime = new Date(drift.toBackupTimestamp ?? "").getTime()
                  
                  // Revert happened between the two backups being compared
                  return revertTime > fromBackupTime && revertTime < toBackupTime
                })
                
                if (recentReverts.length > 0 && drift.changeType === "modified") {
                  const mostRecentRevert = recentReverts[recentReverts.length - 1]
                  
                  // Check if the changes match a revert
                  if (mostRecentRevert.changesReverted && checkIfRevertDrift(drift.changes, mostRecentRevert.changesReverted)) {
                    drift.isRevertDrift = true
                    drift.revertTimestamp = mostRecentRevert.timestamp
                  }
                }
              }
            }
          })
        }
      } catch (error) {
        console.error("Failed to fetch revert metadata:", error)
        // Continue without metadata - don't fail the whole operation
      }
    }
    signal?.throwIfAborted()

    // Readable names for the changed Settings Catalog settings; without them the page derives names from the IDs.
    const definitionIds = definitionIdsIn(drifts.flatMap(drift => drift.changes ?? []))
    let settingNames: DriftResult["settingNames"]
    if (definitionIds.length > 0) {
      report({ phase: "history", detail: "Reading setting names", done: stats.compared, total: stats.compared })
      try {
        const token = () => getGraphToken(tenantId, appId, clientSecret, signal)
        settingNames = (await resolveSettingNames(definitionIds, async () => graphCaller(await token(), fetch, { refreshToken: token }), signal)).names
      } catch (error) {
        if (signal?.aborted) throw error
        console.error("Failed to read setting names:", error)
      }
    }
    signal?.throwIfAborted()

    // Keep the policy totals separate. A verified companion pair lets the page compare inventory
    // in bounded windows without saving directory objects or their members in the drift result.
    let inventoryBackups: DriftResult["inventoryBackups"]
    const unknownTypes = new Set(coverage.unknown)
    if (!isLargeBackup(olderBackup.name) && !isLargeBackup(newerBackup.name)) {
      const backups = [olderBackup, newerBackup]
      const declared = new Set<string>()
      for (const { metadata } of backups) {
        const outcomes = (metadata as Record<string, unknown>).LargeBackupOutcomes
        if (!Array.isArray(outcomes)) continue
        for (const outcome of outcomes) if (typeof outcome?.Folder === "string") declared.add(outcome.Folder)
      }
      const comparableInventory = new Set<string>()
      if (backups.some(backup => backup.metadata.CompanionBackup)) {
        const companionOf = async (backup: SelectedBackup) => {
          const id = backup.metadata.CompanionBackup
          if (!isBackupName(id) || !isLargeBackup(id)) return null
          try {
            const metadata = await loadMetadata(id)
            if (!metadata || !matchingCompanions(backup.name, backup.metadata, id, metadata)) return null
            for (const folder of Object.keys(largeIndexes(metadata))) declared.add(folder)
            return completeHalf(metadata) ? { id, metadata } : null
          } catch {
            signal?.throwIfAborted()
            return null
          }
        }
        const current = await companionOf(newerBackup)
        if (pair.categories && current) {
          try {
            const inventoryPair = await selectBackupPair({
              folders: backupFolders, tenantId, comparison: current.id, categoryBaselines: true, signal, unopened,
              load: async id => {
                if (id === current.id) return current.metadata
                const metadata = await loadMetadata(id)
                return completeHalf(metadata) ? metadata : null
              },
            })
            inventoryBackups = {
              baseline: inventoryPair.baseline.name, comparison: current.id,
              baselineByFolder: inventoryPair.categories?.baselineByFolder,
            }
            for (const folder of Object.keys(inventoryPair.categories?.baselineByFolder ?? {})) comparableInventory.add(folder)
          } catch (error) {
            signal?.throwIfAborted()
            if (!(error instanceof DriftPairError)) throw error
          }
        } else {
          const earlier = await companionOf(olderBackup)
          if (earlier && current) {
            inventoryBackups = { baseline: earlier.id, comparison: current.id }
            const earlierIndexes = largeIndexes(earlier.metadata)
            const currentIndexes = largeIndexes(current.metadata)
            for (const folder of comparisonCoverage(earlier.metadata, current.metadata).shared) {
              if (earlierIndexes[folder]?.complete && currentIndexes[folder]?.complete) comparableInventory.add(folder)
            }
          }
        }
      }
      if (!declared.size && !largeFolders.length && !inventoryBackups && backups.some(backup => (backup.metadata as Record<string, unknown>).CompanionBackup)) {
        declared.add("Large inventory")
      }
      for (const folder of declared) {
        if (documentItems || comparableInventory.has(folder)) {
          if (!largeFolders.includes(folder)) largeFolders.push(folder)
        } else unknownTypes.add(folder)
      }
    }

    const result: DriftResult = {
      drifts,
      ...(inventoryBackups ? { inventoryBackups } : {}),
      ...(largeFolders.length ? { largeFolders } : {}),
      summary: summarizeDrifts(drifts),
      lastScan: new Date().toISOString(),
      backupsAnalyzed: Math.max(2, groups.length + 1),
      ...(pair.categories ? { baselineByFolder: pair.categories.baselineByFolder } : {}),
      ...(typeof newerBackup.metadata.Profile === "string" && newerBackup.metadata.Profile ? { profile: newerBackup.metadata.Profile } : {}),
      baseline: backupRef(olderBackup),
      comparison: backupRef(newerBackup),
      warnings,
      ...(unknownTypes.size ? { unknownTypes: [...unknownTypes] } : {}),
      ...(coverage.legacyReadFailure ? { legacyReadFailure: true } : {}),
      stats,
      ...(settingNames ? { settingNames } : {}),
    }
    return NextResponse.json(result)
  } catch (error) {
    // The header tells the audit recorder that the admin stopped the scan; it did not fail.
    if (hooks?.signal.aborted) return NextResponse.json({ error: "The drift scan was cancelled.", code: "CANCELLED" }, { status: 409, headers: { [CANCELLED_HEADER]: "1" } })
    if (error instanceof DriftPairError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
    if (error instanceof BlobListError) console.error("blob_request_failed", "drift backup listing", error.status)
    else console.error("Detect drifts error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error while detecting drifts" },
      { status: 500 }
    )
  }
}

async function getGraphToken(tenantId: string, appId: string, clientSecret: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: appId, client_secret: clientSecret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
    signal,
  })
  if (!response.ok) throw new Error(`Microsoft Graph sign-in failed (${response.status})`)
  return (await response.json()).access_token
}

/** The backup folders of a container listing; the same names /api/list-backups lists. */
export function parseBackupFolders(xmlText: string): { name: string; timestamp: string }[] {
  return backupFoldersIn(xmlText).map(({ name, timestamp }) => ({ name, timestamp }))
}

// Only broker manifests have validated paths and workload-scoped inventories.
function manifestPolicies(account: string, backup: string, metadata: BackupMetadata, folders: string[]): PolicyFile[] {
  const selected = new Set(folders)
  if (selected.has("CompliancePolicies")) selected.add("DeviceCompliancePolicies")
  const files: PolicyFile[] = []
  for (const [key, item] of Object.entries(itemsOf(metadata as BackupFingerprint) ?? {})) {
    const folder = key.split("/")[0]!
    if (!selected.has(folder)) continue
    const name = backup + "/" + folder + "/" + item.file
    files.push({ name, shared: true, url: `https://${account}.blob.core.windows.net/${backupStoragePath(name)}`, lastModified: "", size: 0 })
  }
  return files
}

/**
 * The policy files of the compared type folders in one backup, folder by folder in the order of
 * `folders`. The backup is listed in one paginated listing rather than once per folder, which took
 * about 40 storage requests per backup.
 */
async function fetchPolicyFiles(
  storageAccountName: string,
  backupFolder: string,
  accessToken: string,
  folders: string[],
  signal?: AbortSignal,
  prefixFolder?: string
): Promise<PolicyFile[]> {
  // The compared types, plus the folder older backups used for compliance policies.
  const aliases = (folder: string) => folder === 'CompliancePolicies' ? [folder, 'DeviceCompliancePolicies'] : [folder]
  const policyTypes = folders.flatMap(aliases)
  const byFolder = new Map<string, PolicyFile[]>(policyTypes.map(folder => [folder, []]))

  signal?.throwIfAborted()
  const prefixes = prefixFolder ? aliases(prefixFolder).map(folder => `${backupFolder}/${folder}/`) : [`${backupFolder}/`]
  const text = (await Promise.all(prefixes.map(prefix => listBlobPages(`https://${storageAccountName}.blob.core.windows.net/intune-backups?restype=container&comp=list&prefix=${encodeURIComponent(prefix)}`, accessToken, signal)))).join("")
  for (const blob of text.match(/<Blob>[\s\S]*?<\/Blob>/g) || []) {
    const nameMatch = blob.match(/<Name>([^<]+)<\/Name>/)
    const lastModifiedMatch = blob.match(/<Last-Modified>([^<]+)<\/Last-Modified>/)
    const sizeMatch = blob.match(/<Content-Length>([^<]+)<\/Content-Length>/)
    if (!nameMatch?.[1] || !nameMatch[1].endsWith('.json')) continue
    const name = decodeXml(nameMatch[1])
    // Files in the backup's own folder (metadata.json) and in types not compared are left out.
    const rest = name.slice(backupFolder.length + 1)
    const files = rest.includes('/') ? byFolder.get(rest.slice(0, rest.indexOf('/'))) : undefined
    files?.push({
      name,
      url: `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`,
      lastModified: lastModifiedMatch?.[1] || '',
      size: parseInt(sizeMatch?.[1] || '0')
    })
  }

  return [...byFolder.values()].flat()
}

/** "<type folder>/<Intune ID>" to the item's file path (Type/Name.json) and fingerprint, from a backup's metadata.json Items. */
function itemsByIdentity(metadata: BackupMetadata): Map<string, { path: string; item: BackupItems[string] }> | null {
  const items = itemsOf(metadata as BackupFingerprint)
  if (!items) return null
  const entries = new Map<string, { path: string; item: BackupItems[string] }>()
  for (const [key, item] of Object.entries(items)) {
    if (item && typeof item.file === 'string' && typeof item.hash === 'string') entries.set(key, { path: `${key.slice(0, key.indexOf('/'))}/${item.file}`, item })
  }
  return entries
}

/** Policy files read at once. */
const READ_CONCURRENCY = 8

/**
 * Added, changed and deleted items between the two backups. Items whose stored fingerprints
 * match in both backups are unchanged and not read; backups without fingerprints (made by older
 * versions) are compared file by file. The rest are read a few at a time. A file that cannot be
 * read is reported as a warning and left out, rather than failing the whole comparison.
 *
 * For backups with Items, the counts match the backup list's changes (compareBackups) for the same
 * pair, except where drift deliberately reports less: an item whose fingerprint changed only in
 * properties compareObjects ignores (such as description or @odata.type) is not reported as
 * modified. New items whose name starts with "[Restored]" are reported and flagged as likely
 * restored copies, because a legitimately created policy can carry the same prefix.
 */
async function detectDrifts(
  newerPolicies: PolicyFile[],
  olderPolicies: PolicyFile[],
  newerBackup: SelectedBackup,
  olderBackup: SelectedBackup,
  accessToken: string,
  options: { signal?: AbortSignal; report: (progress: DriftScanProgress) => void; /** The type folders both backups cover. */ folders: Set<string>; /** List every setting of added and deleted items as their changes. */ documentItems?: boolean }
): Promise<{ drifts: Omit<Drift, "id">[]; warnings: DriftWarning[]; stats: DriftResult["stats"] }> {
  const { signal, report } = options
  const detectedAt = new Date().toISOString()
  const warnings: DriftWarning[] = []
  
  // Remove the backup folder prefix to compare just the policy path
  const relative = (p: PolicyFile) => p.name.substring(p.name.indexOf('/') + 1)
  const newerMap = new Map(newerPolicies.map(p => [relative(p), p]))
  const olderMap = new Map(olderPolicies.map(p => [relative(p), p]))

  // Items are matched by their Intune ID, as compareBackups (the backup list) does, so a renamed
  // policy is one modified item rather than a deleted and an added file. Backups made before
  // metadata recorded Items, and any file Items does not name, are matched by file path.
  type Task = { name: string; change: Drift["changeType"]; newer?: PolicyFile; older?: PolicyFile }
  const tasks: Task[] = []
  const pairedNewer = new Set<string>()
  const pairedOlder = new Set<string>()
  let unchanged = 0
  const newerItems = itemsByIdentity(newerBackup.metadata)
  const olderItems = itemsByIdentity(olderBackup.metadata)
  if (newerItems && olderItems) {
    // A file metadata names but storage does not hold cannot be compared; reported rather than
    // shown as the item being added or deleted.
    const missing = (path: string, backup: string) => warnings.push({ file: path, backup, message: 'Could not be compared: the file is missing from the backup.' })
    const compared = (path: string) => options.folders.has(path.slice(0, path.indexOf('/')))
    for (const [key, after] of newerItems) {
      const before = olderItems.get(key)
      const newer = newerMap.get(after.path)
      if (!newer) {
        if (!compared(after.path)) continue
        missing(after.path, newerBackup.name)
        if (before) pairedOlder.add(before.path)
        continue
      }
      pairedNewer.add(after.path)
      if (before && !olderMap.has(before.path) && compared(before.path)) { missing(before.path, olderBackup.name); continue }
      const older = before && !pairedOlder.has(before.path) ? olderMap.get(before.path) : undefined
      if (!before || !older) { tasks.push({ name: after.path, change: 'added', newer }); continue }
      pairedOlder.add(before.path)
      // The same assignment handling as compareBackups: reading assignments now that an older version could not is no change.
      if (sameItem(before.item, after.item)) { unchanged++; continue }
      // Named by the baseline file: reverting a modified item restores it from the baseline backup.
      tasks.push({ name: before.path, change: 'modified', newer, older })
    }
    for (const [key, before] of olderItems) {
      const older = olderMap.get(before.path)
      if (!older || pairedOlder.has(before.path) || newerItems.has(key)) continue
      pairedOlder.add(before.path)
      tasks.push({ name: before.path, change: 'deleted', older })
    }
  }
  for (const [name, newer] of newerMap) {
    if (pairedNewer.has(name)) continue
    const older = pairedOlder.has(name) ? undefined : olderMap.get(name)
    if (!older) { tasks.push({ name, change: 'added', newer }); continue }
    pairedOlder.add(name)
    tasks.push({ name, change: 'modified', newer, older })
  }
  for (const [name, older] of olderMap) if (!pairedOlder.has(name)) tasks.push({ name, change: 'deleted', older })

  const base = {
    tenant: "Current Tenant",
    tenantId: "current-tenant",
    detectedAt,
    fromBackup: olderBackup.name,
    toBackup: newerBackup.name,
    fromBackupTimestamp: olderBackup.timestamp,
    toBackupTimestamp: newerBackup.timestamp,
    affectedPolicies: 1,
    affectedDevices: 0,
    comparisonIndex: 0,
  }
  const fallbackName = (name: string) => name.split('/').pop()?.replace('.json', '') || 'Unknown'

  let done = 0
  const progress = () => report({ phase: "comparing", detail: `Comparing policies: ${done} of ${tasks.length}`, done, total: tasks.length })
  progress()

  const results = await mapLimit(tasks, READ_CONCURRENCY, async (task): Promise<Omit<Drift, 'id'> | null> => {
    // Checked before every read, so a cancelled scan reads nothing further.
    signal?.throwIfAborted()
    const read = async (file: PolicyFile, backup: string): Promise<PolicyContent | null> => {
      try {
        return await fetchPolicyContent(file.url, accessToken, signal)
      } catch (error) {
        if (signal?.aborted || historyTransportFailed(error)) throw error
        warnings.push({ file: relative(file), backup, message: error instanceof Error ? error.message : 'The file could not be read.' })
        return null
      }
    }
    try {
      const policyType = getPolicyType(task.name)
      const folder = task.name.split("/")[0]
      const projected = [olderBackup, newerBackup].some(({ metadata }) =>
        Array.isArray(metadata.RedactedFolders) && metadata.RedactedFolders.includes(folder))
      if (task.change === 'added') {
        const policyContent = await read(task.newer!, newerBackup.name)
        if (!policyContent && (task.newer ?? task.older)?.shared) return null
        const likelyRestoredCopy = [policyContent?.displayName, policyContent?.name].some(name => typeof name === 'string' && name.startsWith('[Restored]'))
        return {
          ...base,
          severity: determineSeverity(policyType, "added", policyContent),
          type: policyType,
          configName: policyContent?.displayName || policyContent?.name || fallbackName(task.name),
          backupFile: task.name,
          configId: policyContent?.id || '',
          changeType: "added",
          description: `New ${policyType} policy added`,
          impact: determineImpact(policyType, "added", policyContent),
          ...(likelyRestoredCopy ? { likelyRestoredCopy: true } : {}),
          ...(options.documentItems && policyContent ? { changes: documentItem(serviceComparison(projected, policyContent, null)[0], "added") } : {}),
        }
      }
      if (task.change === 'deleted') {
        const policyContent = await read(task.older!, olderBackup.name)
        if (!policyContent && (task.newer ?? task.older)?.shared) return null
        return {
          ...base,
          severity: determineSeverity(policyType, "deleted", policyContent),
          type: policyType,
          configName: policyContent?.displayName || policyContent?.name || fallbackName(task.name),
          backupFile: task.name,
          configId: policyContent?.id || '',
          changeType: "deleted",
          description: `${policyType} policy deleted`,
          impact: determineImpact(policyType, "deleted", policyContent),
          ...restoreBlockers(task.name, policyContent),
          ...(options.documentItems && policyContent ? { changes: documentItem(serviceComparison(projected, policyContent, null)[0], "deleted") } : {}),
        }
      }
      const [newerContent, olderContent] = await Promise.all([read(task.newer!, newerBackup.name), read(task.older!, olderBackup.name)])
      // Without both versions there is nothing to compare; the warning says which file is missing.
      if (!newerContent || !olderContent) return null
      const compared = serviceComparison(projected, ...withoutUnreadAssignments(typeOfFile(task.name), olderContent, newerContent))
      const changes = options.documentItems ? redactedChanges(compared[0], compared[1]) : compareObjects(...compared)
      if (changes.length === 0) return null
      const previousName = olderContent?.displayName || olderContent?.name
      return {
        ...base,
        severity: determineSeverity(policyType, "modified", newerContent, changes),
        type: policyType,
        configName: newerContent?.displayName || newerContent?.name || fallbackName(task.name),
        ...(previousName && previousName !== (newerContent?.displayName || newerContent?.name) ? { previousName } : {}),
        backupFile: task.name,
        configId: newerContent?.id || '',
        changeType: "modified",
        description: generateChangeDescription(policyType, changes),
        impact: determineImpact(policyType, "modified", newerContent, changes),
        changes,
        ...restoreBlockers(task.name, olderContent),
      }
    } finally {
      done++
      progress()
    }
  })

  const drifts = results.filter((drift): drift is Omit<Drift, 'id'> => drift !== null)
  return { drifts, warnings, stats: { compared: tasks.length, unchanged } }
}

/**
 * Every setting of an added or deleted item, as changes from or to "not set", so a change report
 * lists them with the same names and values as a modified item. Settings Catalog settings and
 * OMA-URI settings are one row each; other properties one row per value.
 */
export function documentItem(content: unknown, change: "added" | "deleted"): DriftChange[] {
  const redacted = reportRedact(content)
  const empty = emptyLike(redacted)
  // Every row: the report lists the first MAX_REPORT_SETTINGS and counts the rest.
  return change === "added" ? compareObjects(empty, redacted) : compareObjects(redacted, empty)
}

/**
 * The changes of a modified item for a change report, which can leave the device by email:
 * compared with secret values redacted, plus one "Secret values" row when a secret changed, so
 * the item still shows as changed without its secret.
 */
export function redactedChanges(older: unknown, newer: unknown): DriftChange[] {
  const changes = compareObjects(reportRedact(older), reportRedact(newer))
  const shown = new Set(changes.map(change => change.field))
  const hidden = compareObjects(older, newer).some(change => !shown.has(change.field))
  return hidden ? [...changes, { field: 'secretValues', oldValue: REDACTED, newValue: REDACTED, displayName: 'Secret values' }] : changes
}

/**
 * Secrets redacted as in every export, and the value of every encrypted OMA-URI setting too: its
 * name is not secret-like, but isEncrypted says the value is one (a Wi-Fi key, a certificate password).
 */
function reportRedact(value: unknown): unknown {
  return redactSecrets(redactEncryptedValues(value))
}

/**
 * The same shape with every array empty and every value undefined. The keys stay, in their order,
 * so the documented settings follow the item's own property order.
 */
function emptyLike(value: unknown): unknown {
  if (Array.isArray(value)) return []
  if (value === null || typeof value !== 'object') return undefined
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, emptyLike(entry)]))
}

async function fetchPolicyContent(url: string, accessToken: string, signal?: AbortSignal): Promise<PolicyContent> {
  const response = await fetch(url, { headers: { 'x-ms-version': '2021-12-02', Authorization: `Bearer ${accessToken}` }, signal })
  if (!response.ok) throw new Error(`The file could not be read (${response.status}).`)
  return await response.json()
}

/** The drift page maps these three labels back to their backup folders. */
const LEGACY_LABELS: Record<string, string> = {
  DeviceConfigurations: 'Device Configuration',
  CompliancePolicies: 'Compliance Policy',
  DeviceCompliancePolicies: 'Compliance Policy',
  ConfigurationPolicies: 'Configuration Policy',
}

/** The type folder holds the file, with or without the backup folder in front of it. */
function folderOf(fileName: string): string {
  const parts = fileName.split('/')
  return parts[parts.length - 2] ?? ''
}

function typeOfFile(fileName: string) {
  const folder = folderOf(fileName)
  return typeForFolder(folder === 'DeviceCompliancePolicies' ? 'CompliancePolicies' : folder)
}

/**
 * Why the backed-up snapshot cannot be created again or written back in place, in the drift
 * field names, so the page can leave out actions Intune would refuse (such as recreating an
 * app whose installer a backup cannot hold) instead of failing them halfway. Only what the
 * snapshot itself proves is recorded: the newer backup is not the live item, so it is not
 * passed as the current version the way the restore preview passes the live one. A check
 * that cannot run leaves the actions offered; the restore itself still refuses server-side,
 * and one odd snapshot must not fail the whole comparison.
 */
function restoreBlockers(fileName: string, snapshot: PolicyContent | null): Pick<Drift, 'createBlocker' | 'replaceBlocker' | 'reviewAssignments'> {
  const type = typeOfFile(fileName)
  if (!type || !snapshot) return {}
  try {
    const { blocker, replaceBlocker } = restoreCapabilities(type, snapshot as Item)
    return {
      ...(blocker ? { createBlocker: blocker } : {}), ...(replaceBlocker ? { replaceBlocker } : {}),
      ...(type.assign && type.assign !== "post" && Array.isArray(snapshot.assignments) && !assignmentsUnread(type, snapshot)
        ? { reviewAssignments: true } : {}),
    }
  } catch {
    return {}
  }
}

function getPolicyType(fileName: string): string {
  const folder = folderOf(fileName)
  const label = LEGACY_LABELS[folder] ?? typeForFolder(folder)?.label
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : 'Unknown Policy'
}

/** Stable identity for each array item, or null when the items cannot be matched reliably. */
function arrayItemKeys(items: any[], path: string): string[] | null {
  const keys = items.map((item): string | undefined => {
    if (item === null || typeof item !== 'object') return JSON.stringify(item)
    if (path.endsWith('omaSettings')) return item.displayName || item.omaUri
    // App protection and app list entries are identified by their package or bundle ID; without
    // it, one added app would shift every later index and read as dozens of changed apps.
    const identifier = item.mobileAppIdentifier ?? item
    if (typeof identifier?.packageId === 'string' && identifier.packageId) return identifier.packageId
    if (typeof identifier?.bundleId === 'string' && identifier.bundleId) return identifier.bundleId
    return item.settingInstance?.settingDefinitionId ?? item.settingDefinitionId
  })
  if (keys.some(key => typeof key !== 'string') || new Set(keys).size !== keys.length) return null
  return keys as string[]
}

// Skip metadata fields and fields that should not be considered as drifts.
// '@odata.type' is not skipped: it is the discriminator, so flipping an assignment target
// from groupAssignmentTarget to exclusionGroupAssignmentTarget is a real change.
const SKIP_FIELDS = [
  '@odata.context',
  'lastModifiedDateTime',
  'createdDateTime',
  'modifiedDateTime',  // Changes on every write, like lastModifiedDateTime; backup fingerprints leave it out too
  'id',  // ID changes when policy is recreated
  'version',  // Version auto-increments
  'description',  // Description contains our revert notices
  'settings@odata.context',  // Contains policy ID in URL
  'secretReferenceValueId'  // Regenerated by Intune on every write of an encrypted OMA-URI value
]
const skippedKey = (key: string) => SKIP_FIELDS.includes(key) || key.endsWith('@odata.context') || key.endsWith('@odata.nextLink')

/**
 * Key order independent text of one value, for spotting unchanged items in unkeyed arrays.
 * Skipped fields are left out, so an item that only changed its ID or modified time still
 * counts as unchanged, exactly as the comparison itself treats it.
 */
function canonical(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).filter(key => !skippedKey(key)).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

export function compareObjects(
  oldObj: any,
  newObj: any,
  path: string = '',
  context: any = { parent: null, arrayIndex: null }
): { field: string; oldValue: any; newValue: any; displayName?: string; secret?: true }[] {
  if (path === '') {
    oldObj = withoutTokenSync(roleAssignmentSnapshot(oldObj, "arrays"))
    newObj = withoutTokenSync(roleAssignmentSnapshot(newObj, "arrays"))
  }
  const changes: { field: string; oldValue: any; newValue: any; displayName?: string; secret?: true }[] = []

  if (oldObj === null || newObj === null || typeof oldObj !== 'object' || typeof newObj !== 'object') {
    return JSON.stringify(oldObj) === JSON.stringify(newObj) ? [] : [{ field: path, oldValue: oldObj, newValue: newObj }]
  }


  if (Array.isArray(oldObj) && Array.isArray(newObj)) {
    // Match items by a stable key when every item has a unique one, so an added, removed or
    // reordered setting is reported as itself instead of shifting every later index.
    const oldKeys = arrayItemKeys(oldObj, path)
    const newKeys = arrayItemKeys(newObj, path)
    if (oldKeys && newKeys) {
      const newMap = new Map(newKeys.map((key, i) => [key, newObj[i]]))
      const oldSet = new Set(oldKeys)
      oldKeys.forEach((key, i) => {
        const itemPath = `${path}[${key}]`
        if (newMap.has(key)) changes.push(...compareObjects(oldObj[i], newMap.get(key), itemPath, { parent: oldObj[i], arrayIndex: key, equalityOnly: context.equalityOnly }))
        else changes.push({ field: itemPath, oldValue: oldObj[i], newValue: undefined })
      })
      newKeys.forEach((key, i) => {
        if (!oldSet.has(key)) changes.push({ field: `${path}[${key}]`, oldValue: undefined, newValue: newObj[i] })
      })
    } else {
      // No stable key: match items that are unchanged anywhere in the list first, so an item
      // inserted or removed in the middle is reported as itself instead of shifting every
      // later index. What is left is paired in order only when both sides have the same number
      // of items left (a changed item, such as an assignment whose target flipped); otherwise
      // the leftovers are whole added and removed items.
      const newByValue = new Map<string, number[]>()
      newObj.forEach((item: any, i: number) => {
        const key = canonical(item)
        newByValue.set(key, [...(newByValue.get(key) ?? []), i])
      })
      const matchedNew = new Set<number>()
      const leftoverOld: number[] = []
      oldObj.forEach((item: any, i: number) => {
        const match = (newByValue.get(canonical(item)) ?? []).find(index => !matchedNew.has(index))
        if (match === undefined) leftoverOld.push(i)
        else matchedNew.add(match)
      })
      let leftoverNew = newObj.map((_: any, i: number) => i).filter((i: number) => !matchedNew.has(i))
      // Items whose text differs only inside a nested keyed list (same settings, another
      // order) are unchanged by the comparison's own rules; match those too before giving up.
      // The probe pairs are capped and run with equalityOnly, which disables this same pass
      // inside them: without that, changed items in nested unkeyed lists would re-run the
      // all-pairs search at every level and stall the comparison.
      if (!context.equalityOnly && leftoverOld.length * leftoverNew.length <= 2500) {
        for (const oldIndex of leftoverOld.slice()) {
          const equalAt = leftoverNew.findIndex(newIndex => compareObjects(oldObj[oldIndex], newObj[newIndex], `${path}[${oldIndex}]`, { parent: oldObj[oldIndex], arrayIndex: oldIndex, equalityOnly: true }).length === 0)
          if (equalAt >= 0) {
            leftoverNew.splice(equalAt, 1)
            leftoverOld.splice(leftoverOld.indexOf(oldIndex), 1)
          }
        }
      }
      if (leftoverOld.length === leftoverNew.length) {
        leftoverOld.forEach((oldIndex, position) => {
          changes.push(...compareObjects(oldObj[oldIndex], newObj[leftoverNew[position]!], `${path}[${oldIndex}]`, { parent: oldObj[oldIndex], arrayIndex: oldIndex, equalityOnly: context.equalityOnly }))
        })
      } else {
        for (const i of leftoverOld) changes.push({ field: `${path}[${i}]`, oldValue: oldObj[i], newValue: undefined })
        for (const i of leftoverNew) changes.push({ field: `${path}[${i}]`, oldValue: undefined, newValue: newObj[i] })
      }
    }
    return changes
  }
  
  // Compare all keys in both objects
  const allKeys = new Set([
    ...Object.keys(oldObj || {}),
    ...Object.keys(newObj || {})
  ])
  
  for (const key of allKeys) {
    // Annotations such as assignments@odata.context describe the read, not the configuration.
    if (skippedKey(key)) continue
    
    const oldValue = oldObj?.[key]
    const newValue = newObj?.[key]
    const currentPath = path ? `${path}.${key}` : key
    
    if (typeof oldValue === 'object' && typeof newValue === 'object' && oldValue !== null && newValue !== null) {
      // Recursively compare objects
      changes.push(...compareObjects(oldValue, newValue, currentPath, { parent: oldObj, arrayIndex: null, equalityOnly: context.equalityOnly }))
    } else if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
      const change: any = {
        field: currentPath,
        oldValue,
        newValue
      }
      
      // Add display name for omaSettings values
      if (currentPath.includes('omaSettings') && key === 'value' && context.parent?.displayName) {
        change.displayName = context.parent.displayName
      }

      // The isEncrypted flag sits on the OMA setting, not on this leaf, so mark the change here
      // for the exports. Either side counts: a backup may read back without the flag.
      if (currentPath.includes('omaSettings') && key === 'value' && (oldObj?.isEncrypted === true || newObj?.isEncrypted === true)) {
        change.secret = true
      }

      changes.push(change)
    }
  }
  
  return changes
}

function checkIfRevertDrift(
  driftChanges: { field: string; oldValue: any; newValue: any }[] | undefined,
  revertChanges: { field: string; oldValue: any; revertedTo: any }[] | undefined
): boolean {
  if (!driftChanges || !revertChanges) return false
  
  // For each revert change, check if there's a matching drift change
  for (const revertChange of revertChanges) {
    const matchingDrift = driftChanges.find(dc => {
      // Same field
      if (dc.field !== revertChange.field) return false
      
      // The drift's "old value" should match what we reverted from
      // and the drift's "new value" should match what we reverted to
      const oldValueMatches = JSON.stringify(dc.oldValue) === JSON.stringify(revertChange.oldValue)
      const newValueMatches = JSON.stringify(dc.newValue) === JSON.stringify(revertChange.revertedTo)
      
      return oldValueMatches && newValueMatches
    })
    
    if (!matchingDrift) return false
  }
  
  return true
}

/** Drift policy types (registry labels, capitalized) of the Conditional Access service. */
const CONDITIONAL_ACCESS_TYPES = new Set(['Conditional Access policies', 'Named locations', 'Authentication strengths'])

function determineSeverity(
  policyType: string,
  changeType: string,
  content: any,
  changes?: { field: string; oldValue: any; newValue: any }[]
): "critical" | "warning" | "info" {
  // Critical changes
  if (changeType === "deleted" && policyType === "Compliance Policy") return "critical"
  // Conditional Access decides who can sign in: a deleted object, or a change to who a policy covers, its
  // state or its controls, can lock people out or open access.
  if (CONDITIONAL_ACCESS_TYPES.has(policyType)) {
    if (changeType === "deleted") return "critical"
    if (changes?.some(c => /^(state|conditions\.users|grantControls|sessionControls|conditions\.locations|ipRanges|countriesAndRegions|isTrusted|allowedCombinations)/.test(c.field))) return "critical"
    return "warning"
  }
  
  // Check for security-related field changes
  if (changes) {
    // secureByDefault decides whether devices without a compliance policy pass Conditional Access.
    const criticalFields = ['passwordRequired', 'encryption', 'jailbreak', 'firewall', 'antivirus', 'bitLocker', 'secureByDefault']
    const hasCriticalChange = changes.some(c => 
      criticalFields.some(f => c.field.toLowerCase().includes(f.toLowerCase()))
    )
    if (hasCriticalChange) return "critical"
  }
  
  // Warning level changes
  if (changeType === "deleted") return "warning"
  if (changeType === "modified" && (policyType === "Compliance Policy" || policyType === "Device Configuration" || policyType === "Compliance policy settings")) return "warning"
  
  // Everything else is info
  return "info"
}

function generateChangeDescription(policyType: string, changes: { field: string; oldValue: any; newValue: any; displayName?: string }[]): string {
  if (changes.length === 0) return `${policyType} modified`
  
  // Find the most significant change - look for omaSettings value changes
  const omaValueChange = changes.find(c => c.field.includes('omaSettings') && c.field.includes('.value'))
  const significantChange = omaValueChange || changes.find(c => 
    !c.field.includes('version') && 
    !c.field.includes('modified') &&
    !c.field.includes('description')
  ) || changes[0]
  
  if (!significantChange) return `${policyType} modified`
  
  // Handle omaSettings changes specially
  if (significantChange.field.includes('omaSettings[')) {
    const match = significantChange.field.match(/omaSettings\[([^\]]+)\]\.(.+)/)
    if (match) {
      const [, settingName, property] = match
      if (property === 'value' && settingName) {
        return `${settingName} changed from ${significantChange.oldValue} to ${significantChange.newValue}`
      }
    }
  }
  
  const field = significantChange.field.split('.').pop() || significantChange.field

  // Tenant-wide compliance policy settings, named and valued as the Intune admin center shows them.
  const complianceLabel = complianceSettingLabel(significantChange.field)
  if (complianceLabel) return `${complianceLabel}: ${complianceSettingValue(field, significantChange.oldValue)} to ${complianceSettingValue(field, significantChange.newValue)}`
  
  if (typeof significantChange.oldValue === 'boolean') {
    return `${field} ${significantChange.newValue ? 'enabled' : 'disabled'}`
  }
  
  if (field === 'version') {
    return `Policy version updated`
  }
  
  return `${field} changed from "${significantChange.oldValue}" to "${significantChange.newValue}"`
}

function determineImpact(
  policyType: string,
  changeType: string,
  content: any,
  changes?: { field: string; oldValue: any; newValue: any }[]
): string {
  if (changeType === "deleted") {
    return `${policyType} no longer applied to devices`
  }
  
  if (changeType === "added") {
    return `New ${policyType} will be applied to assigned devices`
  }

  // Tenant-wide settings have no assignments: they decide how Intune evaluates compliance for every device.
  if (policyType === "Compliance policy settings" && changes && changes.length > 0) {
    return `${changes.length} tenant-wide ${changes.length === 1 ? 'change' : 'changes'} can affect the compliance status of enrolled devices`
  }
  
  if (changes && changes.length > 0) {
    return `${changes.length} configuration ${changes.length === 1 ? 'change' : 'changes'} will affect assigned devices`
  }
  
  return "Configuration updated"
}
