import { NextResponse, type NextRequest } from "next/server"
import { backupStoragePath } from "../../../../shared/backup-storage"
import { LOCAL_STORAGE_PREFIX } from "../../../../shared/constants"
import { readJsonCapped } from "../../../../shared/capped-body"
import { expandedEntraScope } from "../../../../shared/intune/entra-scope"
import { isGuid } from "../../../../shared/security"
import { identityRecovery, readRecoveryInventory } from "../../../../main/restore/identity-recovery"
import { readOwnedBackup } from "~/lib/policies/backup-owner"
import { graphCaller } from "~/lib/policies/graph-restore"

async function token(tenantId: string, appId: string, clientSecret: string, scope: string, forceRefresh = false) {
  const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: appId, client_secret: clientSecret, scope, force_refresh: String(forceRefresh), grant_type: "client_credentials" }) })
  if (!response.ok) throw new Error("Sign in again to see what can be recovered.")
  return (await response.json()).access_token as string
}

/**
 * Lab only. What can be brought back from one owned backup, read-only:
 *   POST /api/identity-recovery { tenantId, appId, clientSecret, storageAccountName, backupId }
 * It never writes Graph, the mapping store or the restore journal. The plan gate is `directoryRestore`.
 */
export async function POST(request: NextRequest) {
  if (!expandedEntraScope) return NextResponse.json({ error: "Not found" }, { status: 404 })
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const { tenantId, appId = "", clientSecret = "", storageAccountName, backupId } = body as { tenantId?: string; appId?: string; clientSecret?: string; storageAccountName?: string; backupId?: string }
  const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
  if (!isGuid(tenantId) || (!local && (!appId || !clientSecret)) || typeof storageAccountName !== "string" || !storageAccountName || typeof backupId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(backupId)) return NextResponse.json({ error: "Choose a backup to review." }, { status: 400 })
  try {
    const storageToken = await token(tenantId, appId, clientSecret, "https://storage.azure.com/.default")
    const readBlob = (name: string) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, { headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${storageToken}` } })
    const owned = await readOwnedBackup(readBlob, backupId, tenantId, storageAccountName)
    if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
    if (!owned.owned) return NextResponse.json({ error: "This backup must identify the connected tenant." }, { status: 403 })
    const { inventory, truncated } = await readRecoveryInventory(owned.metadata, async name => {
      const response = await readBlob(`${backupId}/${name}`)
      const json = response.ok ? await readJsonCapped(response, 1024 * 1024) : null
      if (json?.kind !== "json") throw new Error("An inventory page could not be read.")
      return json.value
    })
    const graphToken = await token(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default")
    const graph = graphCaller(graphToken, fetch, { tenant: tenantId, refreshToken: () => token(tenantId, appId, clientSecret, "https://graph.microsoft.com/.default", true) })
    return NextResponse.json(await identityRecovery(graph, tenantId, inventory, truncated))
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Recovery could not be read." }, { status: 409 })
  }
}
