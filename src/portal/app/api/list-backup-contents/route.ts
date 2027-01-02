import { stoppedEarly } from "../../../../shared/intune/backup-status"
import { executionMetadata } from "../../../../main/api/execution-metadata"
import { McpBackupReader } from "../../../../main/mcp/backup-reader"
import { McpRequestError } from "../../../../main/mcp/route-adapter"
import { LOCAL_STORAGE_PREFIX, MAX_BACKUP_ARCHIVE_BYTES } from "../../../../shared/constants"
import { isBearerToken } from "../../../../shared/security"
import { signInLogCode } from "../../../../shared/sign-in-errors"
import { backupStoragePath, isLargeBackup, LOCAL_BACKUP_ACCESS_DENIED } from "../../../../shared/backup-storage"
import { browseLargeFolder, largeContents } from "../../../../main/backup/large-page"
import { largeIndexes } from "../../../../shared/large-backup"
import { readJsonCapped } from "../../../../shared/capped-body"
import { BlobListError, decodeXml, listBlobPages } from "~/lib/storage/list"
import { INTUNE_TYPES, restoreCapability, typeForFolder, type Item } from "../../../../shared/intune/registry"
import { writeBlocker } from "../../../../shared/intune/restore-plan"
import { isBackupName } from "../../../../shared/intune/backup-names"
import { type NextRequest, NextResponse } from "next/server"
import { redactSnapshot, validPolicyPath } from "~/lib/policies/restore"
import { readOwnedBackup } from "~/lib/policies/backup-owner"

interface PolicyFile {
  name: string
  path: string
  size: number
  type: string
  displayName?: string
}

/** One Intune type in a backup, in registry order. */
interface BackupGroup {
  folder: string
  label: string
  area: string
  /** Why this type cannot be recreated, when it is kept for reference only. */
  limitation?: string
  policies: PolicyFile[]
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const {
      tenantId,
      appId,
      clientSecret,
      subscriptionId,
      resourceGroupName,
      storageAccountName,
      backupId
    } = body

    const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    if (!tenantId || (!local && (!appId || !clientSecret)) || !subscriptionId || !resourceGroupName || !storageAccountName || !backupId) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }
    // Only a real backup folder name may be listed, never a shared prefix such as "metadata".
    if (!isBackupName(backupId)) {
      return NextResponse.json({ error: "Invalid backup ID" }, { status: 400 })
    }

    // Get access token for Azure Storage data plane operations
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
      if (local && tokenResponse.status === 403) return NextResponse.json({ error: LOCAL_BACKUP_ACCESS_DENIED }, { status: 403 })
      const errorData = await tokenResponse.text()
      console.error("Azure auth error:", signInLogCode(errorData) ?? "token_request_failed")
      return NextResponse.json(
        { error: "Failed to authenticate with Azure", details: errorData },
        { status: 401 }
      )
    }

    const tokenData = await tokenResponse.json().catch(() => null)
    const accessToken = tokenData?.access_token
    if (!isBearerToken(accessToken)) {
      console.error("Azure auth error:", "token_invalid_response")
      return NextResponse.json({ error: "Microsoft returned an invalid sign-in response. Try again." }, { status: 502 })
    }

    const readBackupBlob = (name: string) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, {
      headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${accessToken}` },
      ...(executionMetadata.getStore()?.trigger === "mcp" ? { signal: request.signal } : {}),
    })
    const owner = await readOwnedBackup(readBackupBlob, backupId, tenantId, storageAccountName)
    if (executionMetadata.getStore()?.trigger === "mcp") {
      const inventory = McpBackupReader.fromOwnership(backupId, owner, readBackupBlob)
      return NextResponse.json(await inventory.details(body.folder, body.offset, body.limit))
    }
    if (!owner.ok) return NextResponse.json({ error: owner.error }, { status: owner.status })
    const { itemPath } = body
    if (itemPath !== undefined) {
      if (!validPolicyPath(itemPath, backupId)) return NextResponse.json({ error: "Select items from the chosen backup" }, { status: 400 })
      const response = await readBackupBlob(itemPath)
      const json = response.ok ? await readJsonCapped(response, MAX_BACKUP_ARCHIVE_BYTES) : null
      if (json?.kind !== "json" || !json.value || typeof json.value !== "object" || Array.isArray(json.value)) {
        return NextResponse.json({ error: "The backup file could not be read." }, { status: 502 })
      }
      const snapshot = json.value as Item
      redactSnapshot(typeForFolder(itemPath.split("/")[1]!)?.folder ?? "", snapshot)
      return NextResponse.json({ snapshot })
    }
    if (owner.metadata?.LargeItems) {
      const read = async (name: string) => {
        const response = await fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(`${backupId}/${name}`)}`, { headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${accessToken}` } })
        if (!response.ok) throw new Error("Inventory page could not be read")
        const json = await readJsonCapped(response, 1024 * 1024)
        if (json.kind !== "json") throw new Error("Invalid inventory page")
        return json.value
      }
      if (body.largeFolder !== undefined) {
        if (typeof body.largeFolder !== "string" || (body.largeSearch !== undefined && (typeof body.largeSearch !== "string" || body.largeSearch.length > 200))) return NextResponse.json({ error: "Invalid inventory request" }, { status: 400 })
        if (!largeIndexes(owner.metadata)[body.largeFolder]?.complete) return NextResponse.json({ error: "This inventory was not saved completely, so its objects cannot be listed." }, { status: 409 })
        return NextResponse.json(await browseLargeFolder(owner.metadata, body.largeFolder, body.largePage ?? 0, body.largeSearch ?? "", read))
      }
      return NextResponse.json(await largeContents(owner.metadata, backupId, body.largePage ?? 0, read))
    }

    if (isLargeBackup(backupId)) return NextResponse.json({ error: "This large backup has no readable inventory yet" }, { status: 409 })

    const groups = new Map<string, BackupGroup>()
    const blobPattern = /<Blob>[\s\S]*?<Name>(.*?)<\/Name>[\s\S]*?<Content-Length>(\d+)<\/Content-Length>[\s\S]*?<\/Blob>/g
    const add = (blobName: string, size: number) => {
      const [, folder = "", fileName = ""] = blobName.split("/")
      // Backups from older app versions stored compliance policies under this name.
      const type = typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
      if (!type || !fileName.endsWith(".json") || blobName.split("/").length !== 3) return
      const group = groups.get(type.folder) ?? { folder: type.folder, label: type.label, area: type.area, ...(type.restore === "metadata" ? { limitation: type.limitation } : restoreCapability(type) === "none" ? { limitation: writeBlocker(type, "create") } : {}), policies: [] }
      group.policies.push({ name: fileName, path: blobName, size, type: type.folder, displayName: fileName.replace(/\.json$/, "") })
      groups.set(type.folder, group)
    }

    let metadata = owner.metadata ?? undefined
    if (owner.shared) {
      // The service already scoped and validated the manifest. Preview checks
      // each selected payload, including files missing from storage.
      if (!stoppedEarly(metadata?.Status) && !["running", "incomplete"].includes(String(metadata?.Status).toLowerCase())) {
        for (const [id, item] of Object.entries<{ file: string }>(metadata?.Items ?? {})) {
          add(backupId + "/" + id.split("/")[0] + "/" + item.file, 0)
        }
      }
    } else {
      const listUrl = `https://${storageAccountName}.blob.core.windows.net/intune-backups?restype=container&comp=list&prefix=${encodeURIComponent(`${backupId}/`)}`
      const xmlText = await listBlobPages(listUrl, accessToken)
      for (const match of xmlText.matchAll(blobPattern)) add(decodeXml(match[1] ?? ""), parseInt(match[2]!))
      const owned = await readOwnedBackup(readBackupBlob, backupId, tenantId)
      if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
      metadata = owned.metadata ?? undefined
    }

    const ordered = INTUNE_TYPES.map((type) => groups.get(type.folder)).filter((group): group is BackupGroup => !!group)
    for (const group of ordered) group.policies.sort((a, b) => (a.displayName || "").localeCompare(b.displayName || ""))

    return NextResponse.json({
      backupId,
      content: { groups: ordered, metadata },
      totalPolicies: ordered.reduce((sum, group) => sum + group.policies.length, 0),
    })
  } catch (error) {
    if (executionMetadata.getStore()?.trigger === "mcp") {
      return error instanceof McpRequestError
        ? NextResponse.json({ error: error.message }, { status: error.status })
        : NextResponse.json({ error: "The backup inventory could not be read." }, { status: 500 })
    }
    if (error instanceof BlobListError) console.error("blob_request_failed", "backup contents listing", error.status)
    else console.error("List backup contents error:", error)
    return NextResponse.json(
      { error: "Internal server error while listing backup contents" },
      { status: 500 }
    )
  }
}
