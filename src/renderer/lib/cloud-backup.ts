import { uiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useState } from "react"
import type { Tenant } from "~/contexts/TenantContext"
import { parseCloudSetup, type CloudBackupConfig, type CloudBackupStatus, type SecondaryCopyStatus } from "../../shared/cloud-backup"
import { bridge } from "./bridge"

/**
 * The tenant's cloud backup setup as pasted back from the setup script or template outputs,
 * kept in the app's encrypted store. It is a record of what an Azure administrator created,
 * not a control channel: the app never creates or edits the Azure resources.
 */
const keyOf = (tenantId: string) => `tenuvault_cloud_backup_${tenantId.toLowerCase()}`

export function readCloudConfig(tenantId: string): CloudBackupConfig | null {
  try {
    const raw = bridge.storage.getItemSync(keyOf(tenantId))
    if (!raw) return null
    const parsed = parseCloudSetup(
      Object.entries(JSON.parse(raw) as Record<string, unknown>)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join("\n"),
    )
    return parsed && parsed.tenantId === tenantId.toLowerCase() ? parsed : null
  } catch {
    return null
  }
}

export async function saveCloudConfig(config: CloudBackupConfig): Promise<void> {
  await bridge.storage.setItem(keyOf(config.tenantId), JSON.stringify(config))
}

export async function clearCloudConfig(tenantId: string): Promise<void> {
  await bridge.storage.removeItem(keyOf(tenantId))
}

export interface CloudBackupState {
  config: CloudBackupConfig | null
  status: CloudBackupStatus | null
  /** The newest second copy of any run, also when only backup profiles have run. */
  secondaryCopy: SecondaryCopyStatus | "unavailable" | null
  /** The last status read failure. While set, `status` may be stale, never "no cloud backups". */
  statusError: string | null
  refresh: () => void
  save: (config: CloudBackupConfig) => Promise<void>
  clear: () => Promise<void>
}

/** The pasted cloud setup plus the runbook's last reported run, read from backup storage. */
export function useCloudBackup(tenant: Tenant | null | undefined, explicitTenantId?: string): CloudBackupState {
  const tenantId = tenant?.credentials?.tenantId ?? explicitTenantId ?? ""
  const [config, setConfig] = useState<CloudBackupConfig | null>(null)
  const [status, setStatus] = useState<CloudBackupStatus | null>(null)
  const [secondaryCopy, setSecondaryCopy] = useState<CloudBackupState["secondaryCopy"]>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [refreshes, setRefreshes] = useState(0)

  useEffect(() => {
    setConfig(tenantId ? readCloudConfig(tenantId) : null)
    setStatus(null)
    setSecondaryCopy(null)
    setStatusError(null)
  }, [tenantId])

  useEffect(() => bridge.hostedSettings?.onApplied((event) => {
    if (event.tenantId === tenantId.toLowerCase() && event.result.items.some(({ id }) => id === `${event.tenantId}:cloudBackup`)) {
      setConfig(readCloudConfig(tenantId))
      setStatus(null)
      setSecondaryCopy(null)
      setStatusError(null)
    }
  }), [tenantId])

  useEffect(() => {
    if (!tenant?.credentials || !tenant.resources?.storageAccountName || !config) return
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch("/api/cloud-backup-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...tenant.credentials, ...tenant.resources }),
        })
        const data = (await response.json()) as { cloudStatus?: CloudBackupStatus | null; secondaryCopy?: SecondaryCopyStatus | null; secondaryCopyUnavailable?: boolean; error?: string }
        if (cancelled) return
        if (!response.ok) throw new Error(data.error ?? uiText("cloudBackup.cloudBackupStatusCouldNot"))
        setStatus(data.cloudStatus ?? null)
        setSecondaryCopy(data.secondaryCopyUnavailable ? "unavailable" : data.secondaryCopy ?? null)
        setStatusError(null)
      } catch (error) {
        if (!cancelled) setStatusError(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => { cancelled = true }
  }, [tenant, config, refreshes])

  const save = useCallback(async (next: CloudBackupConfig) => {
    await saveCloudConfig(next)
    setConfig(next)
  }, [])
  const clear = useCallback(async () => {
    if (!tenantId) return
    await clearCloudConfig(tenantId)
    setConfig(null)
    setStatus(null)
    setSecondaryCopy(null)
  }, [tenantId])

  return { config, status, secondaryCopy, statusError, refresh: () => setRefreshes((count) => count + 1), save, clear }
}
