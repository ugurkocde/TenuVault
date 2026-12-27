import { DocumentationError } from "./errors"
import { AuditStorageService } from "~/lib/audit/storage"
import { decodeXml, listBlobPages } from "~/lib/storage/list"
import { backupContainer, backupStoragePath } from "../../shared/backup-storage"
import { localStorageAccountName } from "../../shared/constants"
import type { DocumentSource, DocumentStorage } from "../../shared/documentation"
import { isBackupName } from "../../shared/intune/backup-names"
import { assertStorageAccountName } from "../../shared/storage-account"
import type { FeatureDeps, TenantProfile } from "../features/deps"
import { isLocalAccount } from "../storage/blob-emulator"

export interface SourceContext {
  storage: DocumentStorage
  audit: AuditStorageService
}

/** The account, storage credentials and fetch bridge are selected in main, never by the report. */
export function openSources(profile: TenantProfile, accessToken: string, fetcher: typeof fetch, signal: AbortSignal): SourceContext {
  const { storageAccountName, tenantId } = profile
  assertStorageAccountName(storageAccountName)
  const local = isLocalAccount(storageAccountName)
  if (local ? storageAccountName !== localStorageAccountName(tenantId) : !accessToken) throw new DocumentationError("Check the tenant's backup storage connection.")
  const origin = "https://" + storageAccountName + ".blob.core.windows.net/"
  const readOnly: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin + "/" !== origin || (init?.method ?? (input instanceof Request ? input.method : "GET")) !== "GET") throw new DocumentationError("Only backup storage reads are permitted.")
    return fetcher(input, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), redirect: "error" })
  }
  const audit = new AuditStorageService({ storageAccountName, accessToken, fetch: readOnly, provisionContainer: false })
  audit.reportReadGaps = true
  return {
    audit,
    storage: {
      tenantId, tenantName: profile.name, storageAccountName, signal,
      read(path) {
        const [backup, ...parts] = path.split("/")
        if (!isBackupName(backup) || !parts.length || parts.some(p => !p || p === "." || p === ".." || p.includes("\\"))) throw new DocumentationError("Invalid backup file.")
        return readOnly(origin + backupStoragePath(path), { headers: { "x-ms-version": "2021-12-02", authorization: "Bearer " + accessToken } })
      },
      async list(backupId) {
        if (!isBackupName(backupId)) throw new DocumentationError("Invalid backup.")
        const url = new URL(backupContainer(backupId), origin)
        url.search = new URLSearchParams({ restype: "container", comp: "list", prefix: backupId + "/" }).toString()
        const listing = await listBlobPages(url.href, accessToken, signal, readOnly)
        return Array.from(listing.matchAll(/<Name>([^<]+)<\/Name>/g), entry => decodeXml(entry[1]!)).filter(path => path.startsWith(backupId + "/"))
      },
    },
  }
}

/** Reuse the tenant-filtered discovery rules, including hidden companion halves and retries. */
export async function sourceHistory(deps: FeatureDeps, tenantId: string) {
  const response = await deps.api("/api/list-backups", tenantId, { summary: true })
  if (!response.ok) throw new DocumentationError("Backup history could not be read.")
  const history = await response.json()
  if (!Array.isArray(history?.backups)) throw new DocumentationError("Backup history is unavailable.")
  const sources: DocumentSource[] = []
  let incomplete = !!(history.warnings?.length || history.unresolved || history.sealed || history.unread?.length || history.damageCheckIncomplete || history.damagedFiles)
  for (const row of history.backups) {
    if (row?.owned !== true || !isBackupName(row?.id) || typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp)) || row.untrustedDate || row.failedItemsOnly) {
      incomplete = true
      continue
    }
    sources.push({
      id: row.id, capturedAt: new Date(row.completedAt ?? row.timestamp).toISOString(),
      status: typeof row.status === "string" ? row.status : "unknown",
      scheduled: row.type === "scheduled",
      ...(typeof row.runId === "string" && { runId: row.runId }),
    })
  }
  return { sources, incomplete }
}
