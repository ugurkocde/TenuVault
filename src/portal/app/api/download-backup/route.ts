import { fromService } from "../../../../shared/history-response"
import { completeHalf, largeRunProblems, matchingCompanions, ordinaryOnlyManifest, withRunRecord } from "../../../../shared/backup-companion"
import { backupStoragePath, isLargeBackup, LOCAL_BACKUP_ACCESS_DENIED } from "../../../../shared/backup-storage"
import { maskBackupAccountIdentifiers } from "../../../../shared/backup-log"
import { manifestStatus } from "../../../../shared/intune/backup-status"
import { verifiedAuditArchive } from "../../../../main/backup/audit-archive"
import { importedZipMetadata } from "../../../../main/backup/archive"
import { exportLargeArchive, exportMixedArchive } from "../../../../main/backup/large-archive"
import { Readable } from "node:stream"
import { decodeXml } from "~/lib/storage/list"
import { csvCell, isSafeArchivePath } from "../../../../shared/security"
import { isBackupName } from "../../../../shared/intune/backup-names"
import { BACKUP_OWNER_FILE, BACKUP_RUN_RECORD_FILE, COPY_HOLD, COPY_READY, DOWNLOAD_CANCELLED_HEADER, LOCAL_STORAGE_PREFIX, MAX_BACKUP_ARCHIVE_BYTES, MAX_BACKUP_ARCHIVE_FILES, MAX_BACKUP_ARCHIVE_TOTAL_BYTES } from "../../../../shared/constants"
import { AUDIT_ARCHIVE_FILE, auditArchiveWindow } from "../../../../shared/intune/audit-archive"
import { readBytesCapped, readJsonCapped } from "../../../../shared/capped-body"
import { type NextRequest, NextResponse } from "next/server"
import { readOwnedBackup, type BackupOwnerRead } from "~/lib/policies/backup-owner"

let saveAuditArchive: ((data: string, fileName: string) => Promise<{ saved: boolean; path?: string }>) | undefined

export function setAuditArchiveSaver(saver: typeof saveAuditArchive): void {
  saveAuditArchive = saver
}

interface ListedFile {
  path: string
  /** Content length from the listing, or null when storage did not report one. */
  size: number | null
}

function metadataForZip(content: Uint8Array, ordinaryExport: Record<string, unknown> | null, tenantId: string): string | Uint8Array | null {
  let metadata: Record<string, unknown> | null = ordinaryExport
  if (!metadata) {
    try { metadata = JSON.parse(new TextDecoder().decode(content)) }
    catch { return content }
  }
  if (metadata?.Status === "Success" && importedZipMetadata(metadata, tenantId).length > MAX_BACKUP_ARCHIVE_BYTES) return null
  if (metadata && typeof metadata.Error === "string" && String(manifestStatus(metadata)).trim().toLowerCase() === "failed") {
    const error = maskBackupAccountIdentifiers(metadata.Error)
    if (error !== metadata.Error) return JSON.stringify({ ...metadata, Error: error })
  }
  return ordinaryExport ? JSON.stringify(ordinaryExport) : content
}

async function requestAccessToken(tenantId: string, appId: string, clientSecret: string) {
  return fetch(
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
}

/** How long a split run's record may take before the early manifest stands. */
const RUN_RECORD_TIMEOUT_MS = 10_000
const COMPANION_UNAVAILABLE = "The other half of this run could not be read in time, so the full download did not start. Try again in a moment, or download the ordinary items only."
const RECORD_UNAVAILABLE = "The run's final result could not be read in time, so the full download did not start. Try again in a moment, or download the ordinary items only."

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const {
      tenantId,
      appId,
      clientSecret,
      storageAccountName,
      backupId,
      auditArchiveFormat,
    } = body

    const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName || !backupId) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }
    // Only a real backup folder name may be listed: a multi-segment or reserved prefix such
    // as "metadata/<tenant-guid>" would otherwise zip another tenant's revert history.
    if (!isBackupName(backupId)) {
      return NextResponse.json({ error: "Invalid backup ID" }, { status: 400 })
    }

    // Get access token for Azure Storage
    const tokenResponse = await requestAccessToken(tenantId, appId, clientSecret)
    if (local && tokenResponse.status === 403) return NextResponse.json({ error: LOCAL_BACKUP_ACCESS_DENIED }, { status: 403 })
    if (!tokenResponse.ok) throw new Error("Failed to get access token")
    const accessToken = (await tokenResponse.json()).access_token

    const readFile = (name: string, signal?: AbortSignal) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, {
      headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${accessToken}` },
      ...(signal ? { signal } : {}),
    })
    const readJsonNow = async (name: string, signal?: AbortSignal) => {
      const response = await readFile(name, signal)
      if (!response.ok) throw new Error(`A backup file could not be read (${response.status})`)
      const content = await readJsonCapped(response, name.endsWith("/metadata.json") ? MAX_BACKUP_ARCHIVE_BYTES : 8 * 1024 * 1024)
      if (content.kind !== "json") throw new Error("A backup file is invalid or oversized")
      return content.value as Record<string, any>
    }
    // A deadline covers the whole read, including storage that does not observe the signal, such as
    // this device's store.
    const readJson = (name: string, signal?: AbortSignal): Promise<Record<string, any>> => !signal ? readJsonNow(name) : Promise.race([
      readJsonNow(name, signal),
      new Promise<never>((_resolve, reject) => {
        const fail = () => reject(new Error("A backup file could not be read in time"))
        if (signal.aborted) fail()
        else signal.addEventListener("abort", fail, { once: true })
      }),
    ])

    if (auditArchiveFormat !== undefined) {
      if (auditArchiveFormat !== "json" && auditArchiveFormat !== "csv") {
        return NextResponse.json({ error: "Choose JSON or CSV." }, { status: 400 })
      }
      if (!saveAuditArchive) return NextResponse.json({ error: "Saving exports is unavailable." }, { status: 500 })
      const owned = await readOwnedBackup(readFile, backupId, tenantId, storageAccountName)
      if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
      const window = owned.owned ? auditArchiveWindow(owned.metadata?.AuditArchive) : undefined
      if (!window) return NextResponse.json({ error: "This backup has no archived Intune audit log." }, { status: 404 })
      const response = await readFile(`${backupId}/${AUDIT_ARCHIVE_FILE}`)
      if (!response.ok) return NextResponse.json({ error: "The archived Intune audit log could not be read." }, { status: response.status })
      const bytes = await readBytesCapped(response, MAX_BACKUP_ARCHIVE_BYTES)
      if (!bytes) return NextResponse.json({ error: "The archived Intune audit log could not be read." }, { status: 413 })
      // An export can serve as evidence, so a file changed after the backup is refused.
      const archive = verifiedAuditArchive(Buffer.from(bytes), owned.metadata?.AuditArchive)
      const fileName = `${backupId}-intune-audit.${auditArchiveFormat}`
      const save = async (content: string) => {
        const result = await saveAuditArchive!(content, fileName)
        // A cancelled dialog wrote no file, so there is no download to record.
        return NextResponse.json({ fileName, ...result }, { headers: result.saved ? { "x-audit-count": String(archive.value.length) } : { [DOWNLOAD_CANCELLED_HEADER]: "1" } })
      }
      if (auditArchiveFormat === "json") return save(JSON.stringify(archive))
      const rows = [["Window from (UTC)", "Window to (UTC)", "Event ID", "Timestamp", "Activity", "Operation", "Result", "Actor", "Resources (JSON)"]]
      for (const event of archive.value) {
        const actor = event.actor as Record<string, unknown> | null | undefined
        rows.push([window.from, window.to, String(event.id), String(event.activityDateTime ?? ""),
          String(event.activity || event.activityType || event.displayName || ""), String(event.activityOperationType ?? ""),
          String(event.activityResult ?? ""), String(actor?.userPrincipalName || actor?.applicationDisplayName || actor?.servicePrincipalName || ""),
          JSON.stringify(event.resources ?? [])])
      }
      const csv = `\ufeff${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`
      return save(csv)
    }

    const readLarge = (name: string) => readJson(`${backupId}/${name}`)
    // Ownership is checked before either archive path reads snapshots.
    let ordinaryExport: Record<string, any> | null = null
    const archiveResponse = async (largeOwner: BackupOwnerRead): Promise<NextResponse | null> => {
      if (!largeOwner.ok) return NextResponse.json({ error: largeOwner.error }, { status: largeOwner.status })
      let metadata = largeOwner.metadata
      // A record that exists but could not be read in time says nothing about the run, so the full
      // download is offered again instead of being refused as incomplete.
      let recordUnavailable = false, companionUnavailable = false
      // A record that is absent or not valid JSON names no run, the same way history reads it.
      const missing = (error: unknown) => error instanceof Error && (error.message.includes("(404)") || error.message.includes("invalid or oversized"))
      // An ordinary-only copy needs neither the run record nor the companion, so large storage never delays it.
      const ordinaryOnlyRequest = body.ordinaryOnly === true && !isLargeBackup(backupId)
      // A split run whose early manifest could not be replaced keeps its final result in its own record.
      if (metadata && !ordinaryOnlyRequest && !isLargeBackup(backupId) && metadata.CompanionBackup !== undefined && typeof metadata.RunStatus !== "string") {
        let record: Record<string, any> | null = null
        try { record = await readJson(`${backupId}/${BACKUP_RUN_RECORD_FILE}`, AbortSignal.timeout(RUN_RECORD_TIMEOUT_MS)) } catch (error) { recordUnavailable = !missing(error) }
        // Without the record the full download cannot be judged, so the admin hears it now, not after a
        // companion lookup that could stall as well.
        if (recordUnavailable) return NextResponse.json({ error: RECORD_UNAVAILABLE, ordinaryOnlyAvailable: true }, { status: 503 })
        metadata = withRunRecord(backupId, metadata, record) ?? metadata
      }
      if (metadata && (metadata.CompanionBackup !== undefined || metadata.LargeBackupOutcomes !== undefined)) {
        const otherId = metadata.CompanionBackup
        let other: Record<string, any> | null = null
        if (!ordinaryOnlyRequest && typeof otherId === "string" && isBackupName(otherId)) {
          // A companion that does not answer in time is not a broken run: the admin can retry, or take the
          // ordinary items.
          try { other = await readJson(`${otherId}/metadata.json`, AbortSignal.timeout(RUN_RECORD_TIMEOUT_MS)) } catch (error) { if (!missing(error) && !(error instanceof Error && /could not be read \(4\d\d\)/.test(error.message))) companionUnavailable = true }
          // An ordinary half that already does not match needs no record to be refused.
          if (other && isLargeBackup(backupId) && typeof other.RunStatus !== "string" && matchingCompanions(backupId, metadata, otherId, other)) {
            let record: Record<string, any> | null = null
            try { record = await readJson(`${otherId}/${BACKUP_RUN_RECORD_FILE}`, AbortSignal.timeout(RUN_RECORD_TIMEOUT_MS)) } catch (error) { recordUnavailable = !missing(error) }
            other = withRunRecord(otherId, other, record) ?? other
          }
        }
        const matches = matchingCompanions(backupId, metadata, otherId, other) && metadata.TenantId?.toLowerCase() === String(tenantId).toLowerCase()
        if (matches && completeHalf(metadata) && completeHalf(other) && !largeRunProblems(isLargeBackup(backupId) ? other! : metadata).length && body.ordinaryOnly !== true) {
          const ordinaryId = isLargeBackup(backupId) ? otherId : backupId, largeId = isLargeBackup(backupId) ? backupId : otherId
          const ordinary = isLargeBackup(backupId) ? other! : metadata, large = isLargeBackup(backupId) ? metadata : other!
          const stream = Readable.from(exportMixedArchive(tenantId, ordinaryId, ordinary, largeId, large, readJson, async name => {
            const response = await readFile(name)
            const bytes = response.ok ? await readBytesCapped(response, MAX_BACKUP_ARCHIVE_BYTES) : null
            return bytes && Buffer.from(bytes)
          }))
          return new NextResponse(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
            headers: { "content-type": "application/x-tar", "content-disposition": `attachment; filename="${ordinaryId}.tar"` },
          })
        }
        if ((recordUnavailable || companionUnavailable) && body.ordinaryOnly !== true) return NextResponse.json({ error: recordUnavailable ? RECORD_UNAVAILABLE : COMPANION_UNAVAILABLE, ordinaryOnlyAvailable: !isLargeBackup(backupId) }, { status: 503 })
        if (isLargeBackup(backupId) || body.ordinaryOnly !== true) return NextResponse.json({ error: "The mixed run is incomplete or its companion does not match. Choose Download ordinary only to export the ordinary snapshots.", ordinaryOnlyAvailable: !isLargeBackup(backupId) }, { status: 409 })
        ordinaryExport = ordinaryOnlyManifest(metadata, ordinaryOnlyRequest ? "An ordinary-only copy was requested." : matches ? "Large companion is incomplete, or an ordinary-only copy was requested." : "Large companion is missing, unreadable or does not match.")
        // Without the run's record an early manifest's placeholders say nothing about the large types, so
        // the copy names them as left out without claiming why.
        if (ordinaryOnlyRequest && typeof metadata.RunStatus !== "string") {
          const export_ = ordinaryExport.Export as { omittedLargeTypes: Array<Record<string, unknown>> }
          ordinaryExport = { ...ordinaryExport, Export: { ...export_, omittedLargeTypes: export_.omittedLargeTypes.map(problem => ({ ...problem, reason: "Not included in this ordinary-only copy." })) } }
        }
      }
      if (largeOwner?.ok && largeOwner.metadata?.LargeItems) {
        const stream = Readable.from(exportLargeArchive(tenantId, backupId, largeOwner.metadata, readLarge))
        return new NextResponse(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
          headers: { "content-type": "application/x-tar", "content-disposition": `attachment; filename="${backupId}.tar"` },
        })
      }

      if (isLargeBackup(backupId)) return NextResponse.json({ error: "Only complete large backups can be downloaded" }, { status: 409 })
      return null
    }
    // Preserve legacy listing, path and size refusals before any file GET. Large declarations
    // or a history hint select streaming before those ordinary ZIP limits are applied.
    const earlyOwner = isLargeBackup(backupId) || body.largeInventory === true
      ? await readOwnedBackup(readFile, backupId, tenantId, storageAccountName) : null
    if (earlyOwner) {
      const response = await archiveResponse(earlyOwner)
      if (response) return response
    }
    // Another tenant's backup in a shared container is refused before its files are listed or counted.
    const owner = earlyOwner ?? await readOwnedBackup(readFile, backupId, tenantId, storageAccountName)
    if (!owner.ok) return NextResponse.json({ error: owner.error }, { status: owner.status })

    // Function to fetch all files with pagination support
    const fetchAllFiles = async (): Promise<ListedFile[]> => {
      const allFiles: ListedFile[] = []
      const seenMarkers = new Set<string>()
      let marker: string | null = null
      let restarts = 0
      let hasMore = true

      while (hasMore) {
        // Build URL with optional marker for pagination
        let listUrl = `https://${storageAccountName}.blob.core.windows.net/intune-backups?restype=container&comp=list&prefix=${encodeURIComponent(`${backupId}/`)}&maxresults=5000`
        if (marker) {
          listUrl += `&marker=${encodeURIComponent(marker)}`
        }

        const listResponse = await fetch(listUrl, {
          headers: {
            'x-ms-version': '2021-12-02',
            'Authorization': `Bearer ${accessToken}`,
          },
        })

        if (marker && listResponse.status === 410 && fromService(listResponse) && restarts++ < 2) {
          allFiles.length = 0
          seenMarkers.clear()
          marker = null
          continue
        }
        if (!listResponse.ok) {
          throw new Error("Failed to list backup contents")
        }

        const xmlText = await listResponse.text()

        // More robust XML parsing - look for all Name elements within Blob elements
        const blobMatches = xmlText.match(/<Blob>[\s\S]*?<\/Blob>/g) || []

        for (const blobXml of blobMatches) {
          const nameMatch = blobXml.match(/<Name>(.*?)<\/Name>/)
          if (nameMatch && nameMatch[1]) {
            const blobName = decodeXml(nameMatch[1])
            // Storage coordination records belong to this primary and must stay out of portable archives.
            if (blobName && !blobName.endsWith('/') && ![BACKUP_OWNER_FILE, BACKUP_RUN_RECORD_FILE, COPY_HOLD, COPY_READY].some(name => blobName === `${backupId}/${name}`)) {
              const sizeMatch = blobXml.match(/<Content-Length>(\d+)<\/Content-Length>/)
              const size = sizeMatch ? Number(sizeMatch[1]) : null
              allFiles.push({ path: blobName, size: size !== null && Number.isSafeInteger(size) ? size : null })
            }
          }
        }

        // Check if there's a NextMarker indicating more results
        const nextMarkerMatch = xmlText.match(/<NextMarker>(.*?)<\/NextMarker>/)
        if (nextMarkerMatch && nextMarkerMatch[1]) {
          marker = decodeXml(nextMarkerMatch[1])
          if (seenMarkers.has(marker)) throw new Error("Storage returned a repeated continuation marker")
          seenMarkers.add(marker)
        } else {
          hasMore = false
        }
      }

      return allFiles
    }

    const listedFiles = await fetchAllFiles()
    const filePaths = listedFiles.map((file) => file.path)
    console.log(`Found ${filePaths.length} files to download from backup ${backupId}`)

    // Log file breakdown by folder for debugging
    const folderCounts: Record<string, number> = {}
    const sampleFiles: Record<string, string[]> = {}

    filePaths.forEach(path => {
      // Extract folder name (the part after backup-id/)
      const parts = path.split('/')
      const folder = parts[1] || 'root'

      // Count files per folder
      folderCounts[folder] = (folderCounts[folder] || 0) + 1

      // Keep sample files for each folder (first 2)
      if (!sampleFiles[folder]) sampleFiles[folder] = []
      if (sampleFiles[folder].length < 2) {
        sampleFiles[folder].push(path)
      }
    })

    console.log('Files per folder:', folderCounts)
    console.log('Sample files by folder:', sampleFiles)

    if (filePaths.length === 0) {
      return NextResponse.json(
        { error: "No files found in backup" },
        { status: 404 }
      )
    }

    // Refuse oversized backups before fetching any file body. The archive is
    // built in memory, so an unbounded backup could kill the app instead of
    // returning an actionable error. Files without a listed length fall back
    // to the file count cap below.
    if (listedFiles.length + 1 > MAX_BACKUP_ARCHIVE_FILES) {
      return NextResponse.json(
        { error: `Download refused: this backup has ${listedFiles.length + 1} files including the export manifest, more than the ${MAX_BACKUP_ARCHIVE_FILES} file limit for a backup download. Restore the backup from Backup Details instead of downloading it, or choose a smaller backup.` },
        { status: 413 }
      )
    }
    const totalBytes = listedFiles.reduce((sum, file) => sum + (file.size ?? 0), 0)
    if (totalBytes > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) {
      return NextResponse.json(
        { error: `Download refused: this backup totals ${totalBytes} bytes, more than the 128 MiB limit for a backup download. Restore the backup from Backup Details instead of downloading it, or choose a smaller backup.` },
        { status: 413 }
      )
    }

    // Archive entries must stay inside the folder they are extracted to.
    const unsafe = filePaths.find((path) => !isSafeArchivePath(path.replace(`${backupId}/`, '')))
    if (unsafe !== undefined) {
      return NextResponse.json({ error: "Download failed: the backup contains a file name that is not a safe archive path." }, { status: 502 })
    }

    if (!earlyOwner) {
      const response = await archiveResponse(owner)
      if (response) return response
    }

    // Import JSZip dynamically
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()

    // Process files in batches to avoid overwhelming the system
    const batchSize = 20 // Increased batch size for better performance
    const results: Array<{success: boolean, path: string}> = []
    let processedFiles = 0

    // Ownership is settled by the shared resolver before any file is read: a shared container can
    // hold other tenants' backups, and those are refused, as are backups whose metadata or
    // ownership marker cannot be read.
    const batches: string[][] = []
    for (let i = 0; i < filePaths.length; i += batchSize) batches.push(filePaths.slice(i, i + batchSize))
    // Actual fetched bytes, rechecked against the cap: listed lengths can be
    // missing or understated, and the archive is built in memory.
    let fetchedBytes = 0
    let oversized = false
    let zippedMetadata: string | undefined
    let zippedAudit: Buffer | undefined

    for (const batch of batches) {
      const batchPromises = batch.map(async (filePath) => {
        try {
          const fileUrl = `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(filePath)}`

          const fileResponse = await fetch(fileUrl, {
            headers: {
              'x-ms-version': '2021-12-02',
              'Authorization': `Bearer ${accessToken}`,
            },
          })

          if (fileResponse.ok) {
            const content = await readBytesCapped(fileResponse, Math.min(MAX_BACKUP_ARCHIVE_BYTES, Math.max(0, MAX_BACKUP_ARCHIVE_TOTAL_BYTES - fetchedBytes)))
            if (content === null) {
              oversized = true
              return { success: false, path: filePath }
            }
            const zipPath = filePath.replace(`${backupId}/`, '')
            const entry = zipPath === "metadata.json" ? metadataForZip(content, ordinaryExport, tenantId) : content
            if (entry === null) {
              oversized = true
              return { success: false, path: filePath }
            }
            const size = Buffer.byteLength(entry)
            fetchedBytes += size
            if (size > MAX_BACKUP_ARCHIVE_BYTES || fetchedBytes > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) {
              oversized = true
              return { success: false, path: filePath }
            }
            zip.file(zipPath, entry, { createFolders: false })
            if (zipPath === "metadata.json") zippedMetadata = typeof entry === "string" ? entry : new TextDecoder().decode(entry)
            if (zipPath === AUDIT_ARCHIVE_FILE) zippedAudit = Buffer.from(entry)

            processedFiles++
            if (processedFiles % 10 === 0 || processedFiles === filePaths.length) {
              console.log(`Progress: ${processedFiles}/${filePaths.length} files processed`)
            }

            return { success: true, path: filePath }
          } else {
            console.error(`Failed to fetch file: ${filePath}, status: ${fileResponse.status}`)
            return { success: false, path: filePath }
          }
        } catch (error) {
          console.error(`Error fetching file ${filePath}:`, error)
          return { success: false, path: filePath }
        }
      })

      const batchResults = await Promise.all(batchPromises)
      results.push(...batchResults)
      if (oversized) {
        return NextResponse.json(
          { error: `Download refused: this backup exceeds the archive limits including import details (32 MiB per file, 128 MiB in total). Restore the backup from Backup Details instead of downloading it, or choose a smaller backup.` },
          { status: 413 }
        )
      }
    }

    const successCount = results.filter(r => r.success).length
    const failedCount = results.filter(r => !r.success).length

    console.log(`Download summary: ${successCount} successful, ${failedCount} failed out of ${filePaths.length} total files`)

    if (successCount === 0) {
      return NextResponse.json(
        { error: "Failed to fetch any files from backup" },
        { status: 500 }
      )
    }

    if (failedCount > 0) {
      return NextResponse.json({ error: `Download failed: ${failedCount} backup files could not be read. Retry to download a complete archive.` }, { status: 502 })
    }

    // The audit archive is evidence, so a download never carries one that is not the one the backup saved.
    const audit = (JSON.parse(zippedMetadata ?? "{}") as { AuditArchive?: unknown }).AuditArchive
    if (audit === undefined) {
      // Left over from an upload the backup never confirmed; the import leaves it out too.
      zip.remove(AUDIT_ARCHIVE_FILE)
    } else {
      try {
        verifiedAuditArchive(zippedAudit, audit)
      } catch {
        return NextResponse.json({ error: "Download failed: the saved Intune audit events are missing or were changed after the backup. Restore the policies from Backup Details instead of downloading them." }, { status: 502 })
      }
    }

    const exportManifest = JSON.stringify({ version: 1, sourceTenantId: tenantId, backupId })
    if (fetchedBytes + Buffer.byteLength(exportManifest) > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) {
      return NextResponse.json({ error: "Backup including its export manifest exceeds 128 MiB." }, { status: 413 })
    }
    zip.file("tenuvault-manifest.json", exportManifest)

    // Generate zip file
    const zipBuffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: {
        level: 6
      }
    })

    if (zipBuffer.length > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) {
      return NextResponse.json({ error: "Compressed backup exceeds the 128 MiB import limit." }, { status: 413 })
    }
    // Return the zip file as a response
    return new NextResponse(new Uint8Array(zipBuffer), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${backupId}${ordinaryExport ? "-ordinary-only" : ""}.zip"`,
        'Content-Length': zipBuffer.length.toString(),
      },
    })
  } catch (error) {
    console.error("Download backup error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error while downloading backup" },
      { status: 500 }
    )
  }
}
