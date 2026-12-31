import { LOCAL_STORAGE_PREFIX, localStorageAccountName } from "../../../../shared/constants"
import { fromService } from "../../../../shared/history-response"
import { isGuid } from "../../../../shared/security"
import { backupStoragePath } from "../../../../shared/backup-storage"
import { NextRequest, NextResponse } from "next/server"
import { readOwnedBackup } from "~/lib/policies/backup-owner"
import { compareLargePage } from "../../../../main/backup/large-page"
import { compareGroupMembers } from "../../../../main/backup/group-membership-drift"
import { largeIndexes } from "../../../../shared/large-backup"
import { isBackupName } from "../../../../shared/intune/backup-names"
import { readBytesCapped } from "../../../../shared/capped-body"
import { comparisonCoverage } from "../../../../shared/intune/backup-read-coverage"

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { tenantId, appId, clientSecret, storageAccountName, backupId, baseline, folder } = body
    const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName || !isBackupName(backupId) || !isBackupName(baseline) || typeof folder !== "string") return NextResponse.json({ error: "Choose an inventory and two backups" }, { status: 400 })
    if (body.groupId !== undefined && (folder !== "Groups" || !isGuid(body.groupId) || !isGuid(tenantId) || (local && storageAccountName.toLowerCase() !== localStorageAccountName(tenantId)))) {
      return NextResponse.json({ error: "Choose a group and two inventories of this tenant." }, { status: 400 })
    }
    const tokenResponse = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: appId ?? "", client_secret: clientSecret ?? "", scope: "https://storage.azure.com/.default", grant_type: "client_credentials" }), signal: request.signal })
    if (!tokenResponse.ok) throw new Error("Storage sign-in failed")
    const token = (await tokenResponse.json()).access_token
    const readResponse = (name: string) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, { headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${token}` }, signal: request.signal })
    const [older, newer] = await Promise.all([readOwnedBackup(readResponse, baseline, tenantId, storageAccountName), readOwnedBackup(readResponse, backupId, tenantId, storageAccountName)])
    if (!older.ok) return NextResponse.json({ error: older.error }, { status: older.status })
    if (!newer.ok) return NextResponse.json({ error: newer.error }, { status: newer.status })
    if (!largeIndexes(older.metadata)[folder]?.complete || !largeIndexes(newer.metadata)[folder]?.complete || !comparisonCoverage(older.metadata, newer.metadata).shared.has(folder)) throw new Error("Both backups must completely cover this inventory")
    const reader = (id: string) => async (name: string) => {
      request.signal.throwIfAborted()
      const response = await readResponse(`${id}/${name}`)
      const metadata = id === baseline ? older.metadata : newer.metadata
      if (metadata?.RedactedFolders?.includes(folder) && !fromService(response)) throw new Error("Invalid inventory page")
      if (!response.ok) throw new Error("Inventory page could not be read")
      const bytes = await readBytesCapped(response, 1024 * 1024)
      if (!bytes) throw new Error("Invalid inventory page")
      return bytes
    }
    if (body.groupId !== undefined) {
      if (!older.owned || !newer.owned) throw new Error("Choose two group inventories of this tenant.")
      return NextResponse.json(await compareGroupMembers(body.groupId, older.metadata!, newer.metadata!, reader(baseline), reader(backupId)))
    }
    const cursor = body.cursor ?? [0, 0]
    if (!Array.isArray(cursor) || cursor.length !== 2) throw new Error("Invalid comparison cursor")
    return NextResponse.json(await compareLargePage(folder, older.metadata!, newer.metadata!, cursor as [number, number], reader(baseline), reader(backupId)))
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Inventory comparison failed" }, { status: 400 }) }
}
