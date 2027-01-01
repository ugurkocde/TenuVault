import { AsyncLocalStorage } from "node:async_hooks"
import type { ApiRequest } from "../../shared/ipc"
import { INTERNAL_API_ORIGIN } from "../../shared/constants"
import { isGuid } from "../../shared/security"

/**
 * Read-only access to the existing backups of a tenant whose paid coverage ended and that
 * Community does not cover: an admin can always browse their own backups and download them.
 *
 * Only a request from the window to one of these routes enters the scope, for the tenant it
 * names. In it, the fetch bridge lets that tenant read its backup storage without a plan. Graph,
 * writes to the local store, other tenants, background work and MCP clients keep the full check.
 */
export const BACKUP_READ_PATHS: ReadonlySet<string> = new Set(["/api/list-backups", "/api/list-backup-contents", "/api/download-backup", "/api/backup-changes"])

const readContext = new AsyncLocalStorage<string>()

/** Whether the current work belongs to a window request that reads this tenant's backups. */
export function inBackupRead(tenantId: string): boolean {
  return readContext.getStore() === tenantId.toLowerCase()
}

/** Runs a request of the window, in the read scope when it reads one tenant's backups. */
export function withBackupRead<T>(request: ApiRequest, run: () => Promise<T>): Promise<T> {
  const tenantId = readTenant(request)
  return tenantId ? readContext.run(tenantId, run) : run()
}

function readTenant(request: ApiRequest): string | null {
  try {
    const path = new URL(request.path, INTERNAL_API_ORIGIN).pathname.replace(/\/$/, "")
    if (request.method.toUpperCase() !== "POST" || !BACKUP_READ_PATHS.has(path) || !(request.body instanceof Uint8Array)) return null
    const body = JSON.parse(new TextDecoder().decode(request.body)) as { tenantId?: unknown } | null
    return isGuid(body?.tenantId) ? body.tenantId.toLowerCase() : null
  } catch {
    return null
  }
}
