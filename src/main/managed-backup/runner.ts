import { BackupEngine, type BackupEngineDeps, type BackupJob, type RunTokens } from "../backup/engine"
import { selectedDestinations } from "../../shared/managed-backup"
import { scheduledResult } from "../backup/scheduler"
import { copyableHalf, matchingCompanions } from "../../shared/backup-companion"
import { BACKUP_RUN_RECORD_FILE, COPY_READY, localStorageAccountName } from "../../shared/constants"
import type { LocalBlobStore } from "../storage/local-blob-store"
import type { CopyQueue, CopyTarget } from "./copies"
import { isBackupName } from "../../shared/intune/backup-names"
import type { PendingCommit, SharedPolicies } from "./policy"
import { BlobWriter } from "../backup/blob-writer"
import { writeStagingRecord } from "../backup/copy-staging"

interface Runner {
  audit?: Pick<BackupEngineDeps, "onStarted" | "onFinished">
  archiveIntuneAudit?: BackupEngineDeps["archiveIntuneAudit"]
  policies: SharedPolicies
  queue: CopyQueue
  store: LocalBlobStore
  account?: string
  services?: BackupEngineDeps["services"]
  // The host binds fetch to this primary and resolves only an approved destination for the tenant.
  fetch: BackupEngineDeps["fetch"]
  reader(tenant: string): RunTokens & { mode: "app-only"; registrationId: string }
  signal?: AbortSignal
  keys?: () => Buffer[]
  background?: (id: string, work: (signal: AbortSignal) => Promise<void>) => void
  onDelivery?(id: string, error?: unknown): void
  key?: () => Buffer
  destination(tenant: string, id: string, signal?: AbortSignal): { target: CopyTarget; key: Buffer }
}

interface TickResult {
  // `retry` follows failures, as a live run does. A coverage gap alone shows Partial and keeps the slot.
  reconciled?: { folder: string; status: "Completed" | "Partial" | "Failed" | "Cancelled"; retry: boolean; missing?: true }
  job?: BackupJob
  staging: "disabled" | "unavailable" | "skipped" | "failed" | "queued"
  delivery: "disabled" | "idle" | "verified" | "failed"
  name?: string | null
}

function completion(job: Pick<BackupJob, "failures" | "coverage" | "readerExclusionsOnly">) {
  return job.failures || (job.coverage === "incomplete" && !job.readerExclusionsOnly) ? "Partial" : "Completed"
}

export function managedResult(job: Pick<BackupJob, "status" | "failures" | "coverage" | "readerExclusionsOnly" | "commitUnconfirmed">) {
  if (job.commitUnconfirmed) return "Commit unconfirmed"
  return job.status === "Completed" ? completion(job) : job.status
}

// A missing response does not imply a missing backup. Only a definitive absence permits replay.
export async function committedRun(writer: Pick<BlobWriter, "readJson">, tenant: string, pending: PendingCommit) {
  const { folder, job } = pending
  if (!isBackupName(folder)) throw new Error("Invalid pending backup")
  const read = async (file: string) => {
    const data = await writer.readJson(folder + "/" + file)
    if (data && (data.TenantId !== tenant || data.RunId !== job || data.BackupFolder !== folder || data.AuthMode !== "app-only")) {
      throw new Error("Conflicting backup record")
    }
    return data
  }
  const metadata = await read("metadata.json")
  if (!metadata) return false
  // Immutable storage keeps the early manifest and creates a separate final record.
  const final = metadata.CompanionBackup && !metadata.RunStatus ? await read(BACKUP_RUN_RECORD_FILE) : metadata
  if (!final) return false
  const outcome = metadata.CompanionBackup ? final.RunStatus : metadata.Status
  switch (outcome) {
    case "Success": {
      // Use the same evidence as the live engine when it sets readerExclusionsOnly.
      let covered = copyableHalf(metadata)
      if (metadata.CompanionBackup) {
        const other = metadata.CompanionBackup
        const companion = isBackupName(other) ? await writer.readJson(other + "/metadata.json") : null
        covered = covered && matchingCompanions(folder, metadata, other, companion) &&
          companion?.AuthMode === "app-only" && copyableHalf(companion)
        const outcomes = final.LargeBackupOutcomes
        if (Array.isArray(outcomes) && outcomes.some(entry => !["saved", "notConfigured"].includes(entry?.Outcome))) {
          covered = covered && copyableHalf({ ...companion, Coverage: "Incomplete", Outcomes: outcomes })
        }
      }
      const failures = (final.RunCounts as { failures?: number } | undefined)?.failures
      return { folder, status: completion({ failures, coverage: covered ? "complete" : "incomplete" }), retry: !!failures } as const
    }
    case "CompletedWithWarnings": return { folder, status: "Partial", retry: true } as const
    case "Cancelled": return { folder, status: "Cancelled", retry: false } as const
    case "Failed": return { folder, status: "Failed", retry: true } as const
    // A record this version cannot read must not hold the slot forever. Retry with a new run.
    default: return { folder, status: "Failed", retry: true } as const
  }
}

/** One host tick. An idle primary still drains the encrypted outbox after restart. */
export async function runManagedTick(host: Runner, tenant: string, now: Date): Promise<TickResult> {
  const { policies, queue } = host
  const claim = policies.claim(tenant, now)
  let reconciled: TickResult["reconciled"]
  let job: BackupJob | undefined
  let staging: TickResult["staging"] = "disabled"
  if (claim) {
    const { policy, slot, token } = claim
    const account = host.account ?? localStorageAccountName(tenant)
    const ids = selectedDestinations(policy)
    let pending = claim.pending
    staging = claim.secondaryUnavailable ? "unavailable" : ids.length ? "skipped" : "disabled"
    try {
      const reader = host.reader(tenant)
      if (reader.mode !== "app-only" || !reader.registrationId) throw new Error("Backup Reader required")
      if (pending) {
        if (account !== pending.account) throw new Error("Primary changed")
        const writer = new BlobWriter(host.fetch, account, async () => account === localStorageAccountName(tenant) ? "" : reader.storage())
        reconciled = await committedRun(writer, tenant, pending) || undefined
        if (reconciled?.status !== "Completed") queue.cancelIntent(pending.job)
        // The record is definitely absent and no attempt is left: say so, or the last result stays unconfirmed.
        if (!reconciled && !claim.canRun) reconciled = { folder: pending.folder, status: "Failed", retry: true, missing: true }
        pending = undefined
      }
      if (!reconciled && claim.canRun) {
        const engine = new BackupEngine({
          ...host.audit,
          archiveIntuneAudit: host.archiveIntuneAudit,
          fetch: host.fetch,
          services: policy.selection ? () => policy.selection! : host.services,
          getToken: async () => { throw new Error("No delegated session on the managed runner") },
          unattendedTokens: () => reader,
          retentionDays: () => policy.retentionDays,
          holdRetention: (tenant, job) => queue.waiting(tenant, job),
          recordCopyHold: ids.length ? run => {
            staging = "failed"
            queue.recordHold(run, host.key?.() ?? host.destination(tenant, ids[0]!).key)
          } : undefined,
          prepareCopy: ids.length ? run => {
            staging = "failed"
            let failure: unknown
            for (const id of ids) {
              try { queue.prepare(id, run, host.key?.() ?? host.destination(tenant, id).key) }
              catch (error) { failure = error }
            }
            if (failure) throw failure
            staging = "queued"
          } : undefined,
        })
        const started = engine.start({ tenantId: tenant, storageAccountName: account,
          clientId: reader.registrationId, trigger: "scheduled", slot, scope: policy.scope })
        const cancel = () => engine.cancel(started.id)
        host.signal?.addEventListener("abort", cancel, { once: true })
        if (host.signal?.aborted) cancel()
        try { job = await engine.waitForJob(started) }
        finally { host.signal?.removeEventListener("abort", cancel) }
        if (job.commitUnconfirmed && job.backupFolder) pending = { job: job.id, account, folder: job.backupFolder }
        else if (managedResult(job) !== "Completed") queue.cancelIntent(job.id)
      }
    } finally {
      // The slot follows the job's status and failures, never its coverage, like every scheduled backup.
      const live = job && scheduledResult(job)
      policies.finish(tenant, token, reconciled ? {
        status: reconciled.status === "Cancelled" ? "Cancelled" : reconciled.retry ? "Failed" : "Completed",
        message: "Stored run: " + reconciled.status, reconciliationOnly: true, retry: reconciled.retry,
      }
        : live ?? { status: "Failed", message: "Managed backup could not start", reconciliationOnly: !!claim.pending }, pending)
    }
  }

  const result = { job, staging, reconciled }
  // A previous tick may have finished staging or discarded the last destination.
  if (host.keys && host.account !== localStorageAccountName(tenant)) {
    await queue.releaseHolds(tenant, host.keys, async hold => {
      if (hold.storageAccountName !== host.account || hold.auth !== "app-only") throw new Error("Primary changed")
      const writer = new BlobWriter(host.fetch, hold.storageAccountName, async () => host.reader(tenant).storage())
      await writeStagingRecord(writer, hold, COPY_READY)
    })
  }
  const ids = policies.deliveryDestinations(tenant)
  if (!ids.length) return { ...result, delivery: "disabled" }
  if (host.background) {
    for (const id of ids) host.background(id, async signal => { await deliverManaged({ ...host, signal }, tenant, id, now) })
    return { ...result, delivery: "idle" }
  }
  const deliveries = await Promise.all(ids.map(id => deliverManaged(host, tenant, id, now)))
  const delivery = deliveries.find(d => d.delivery === "failed") ?? deliveries.find(d => d.delivery === "verified") ?? deliveries[0]!
  return { ...result, ...delivery }
}

export async function deliverManaged(host: Runner, tenant: string, id: string, now: Date): Promise<Pick<TickResult, "delivery" | "name">> {
  const { queue } = host
  let destination: CopyTarget | undefined
  try {
    if (!queue.status(id, tenant).pending || host.signal?.aborted) return { delivery: "idle" }
    const { target, key } = host.destination(tenant, id, host.signal)
    destination = target
    const keys = host.keys?.() ?? [key]
    if (target.id !== id) throw new Error("Destination changed")
    let failed = false
    await queue.materialize(id, tenant, keys, intent => {
      if (intent.storageAccountName !== (host.account ?? localStorageAccountName(tenant)) || intent.auth !== "app-only") throw new Error("Primary changed")
      const writer = new BlobWriter(host.fetch, intent.storageAccountName, async () =>
        intent.storageAccountName === localStorageAccountName(tenant) ? "" : host.reader(tenant).storage())
      return path => writer.readArchiveBytes(path)
    }, now.getTime(), host.signal).catch(() => { failed = true })
    const name = await queue.deliverNext(target, tenant, now.getTime(), keys, host.signal)
    if (name) host.onDelivery?.(id)
    return { delivery: name ? "verified" : failed ? "failed" : "idle", name }
  } catch (error) {
    if (!host.signal?.aborted) host.onDelivery?.(id, error)
    return { delivery: "failed" }
  } finally { destination?.close?.() }
}
