import { uiText } from "@desktop/lib/i18n"
import type { Tenant } from "~/contexts/TenantContext"
import type { BackupJob, useBackupProgress } from "~/contexts/BackupProgressContext"
import type { BackupTarget } from "../components/RunBackupDialog"

type AddJob = ReturnType<typeof useBackupProgress>["addJob"]

/** The tenant as RunBackupDialog needs it, or an error when its backup storage is not chosen yet. */
export function backupTarget(tenant: Tenant): BackupTarget {
  if (!tenant.credentials || !tenant.resources?.storageAccountName) {
    throw new Error(uiText("common.chooseWhereBackupsForThis"))
  }
  return { name: tenant.name, credentials: tenant.credentials, storageAccountName: tenant.resources.storageAccountName }
}

/** Tracks a started backup of a tenant in the floating progress panel. A queued start waits for another tenant's backup. */
export function trackBackup(tenant: Tenant, jobId: string, addJob: AddJob, options: Pick<BackupJob, "isHidden" | "quiet"> & { status?: string } = {}): void {
  if (!tenant.credentials) return
  const queued = options.status === "Queued"
  const displayOptions: Pick<BackupJob, "isHidden" | "quiet"> = { isHidden: options.isHidden, quiet: options.quiet }
  addJob({
    jobId,
    tenantName: tenant.name,
    tenantId: tenant.credentials.tenantId,
    status: queued ? "Queued" : "Running",
    progress: queued ? 0 : 5,
    progressMessage: queued ? "Waiting for another backup to finish..." : "Starting backup...", // i18n-ignore: job state, shown through uiKnown
    startTime: new Date().toISOString(),
    isComplete: false,
    isSuccessful: false,
    credentials: tenant.credentials,
    resources: {
      subscriptionId: tenant.resources?.subscriptionId ?? "",
      resourceGroupName: tenant.resources?.resourceGroupName ?? "",
      automationAccountName: tenant.resources?.automationAccountName ?? "",
      storageAccountName: tenant.resources?.storageAccountName ?? "",
    },
    ...displayOptions,
  })
}

/** Jobs already watched, so starting the same running backup twice reads the list once. */
const watched = new Set<string>()

/**
 * Calls onEnd once the backup job has ended, reading its status every intervalMs. A job the app no
 * longer knows has ended too. A job that is watched already is not watched again, and a watch gives
 * up after maxMs, past the longest a backup runs. Returns a function that stops watching.
 */
export function whenBackupEnds(jobId: string, onEnd: () => void, intervalMs = 3000, maxMs = 60 * 60_000): () => void {
  if (watched.has(jobId)) return () => undefined
  watched.add(jobId)
  // The budget bounds the backup's own run; time spent queued behind another backup does not count.
  let until = Date.now() + maxMs
  let stopped = false
  const stop = () => {
    stopped = true
    clearInterval(timer)
    watched.delete(jobId)
  }
  const timer = setInterval(() => {
    if (Date.now() >= until) return stop()
    void fetch("/api/backup/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId }) })
      .then(async (response) => {
        const data = response.ok ? ((await response.json().catch(() => null)) as { isComplete?: boolean; status?: string } | null) : null
        if (data?.status === "Queued") until = Date.now() + maxMs
        if (stopped || !(response.status === 404 || data?.isComplete)) return
        stop()
        onEnd()
      })
      .catch(() => undefined)
  }, intervalMs)
  return stop
}
