import { BackupEngine, type BackupEngineDeps, type BackupJob, type RunTokens } from "../backup/engine"
import { scheduledResult } from "../backup/scheduler"
import { localStorageAccountName } from "../../shared/constants"
import type { LocalBlobStore } from "../storage/local-blob-store"
import type { CopyQueue, CopyTarget } from "./copies"
import type { SharedPolicies } from "./policy"
import { BlobWriter } from "../backup/blob-writer"

interface Runner {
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
  background?: (work: () => Promise<void>) => void
  key?: () => Buffer
  destination(tenant: string, id: string): { target: CopyTarget; key: Buffer }
}

interface TickResult {
  job?: BackupJob
  staging: "disabled" | "unavailable" | "skipped" | "failed" | "queued"
  delivery: "disabled" | "idle" | "verified" | "failed"
  name?: string | null
}

/** One host tick. An idle primary still drains the encrypted outbox after restart. */
export async function runManagedTick(host: Runner, tenant: string, now: Date): Promise<TickResult> {
  const { policies, queue } = host
  const claim = policies.claim(tenant, now)
  let job: BackupJob | undefined
  let staging: TickResult["staging"] = "disabled"
  if (claim) {
    const { policy, slot, token } = claim
    const account = host.account ?? localStorageAccountName(tenant)
    const id = policy.secondaryId
    staging = claim.secondaryUnavailable ? "unavailable" : id ? "skipped" : "disabled"
    try {
      const reader = host.reader(tenant)
      if (reader.mode !== "app-only" || !reader.registrationId) throw new Error("Backup Reader required")
      const engine = new BackupEngine({
        fetch: host.fetch,
        services: policy.selection ? () => policy.selection! : host.services,
        getToken: async () => { throw new Error("No delegated session on the managed runner") },
        unattendedTokens: () => reader,
        retentionDays: () => policy.retentionDays,
        holdRetention: (tenant, job) => !!id && queue.waiting(tenant, job, id),
        prepareCopy: id ? run => {
          staging = "failed"
          queue.prepare(id, run, host.key?.() ?? host.destination(tenant, id).key)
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
      if (!job.commitUnconfirmed && job.status !== "Completed") queue.cancelIntent(job.id)
    } finally {
      policies.finish(tenant, token, job ? scheduledResult(job) : { status: "Failed", message: "Managed backup could not start" })
    }
  }

  const result = { job, staging }
  if (host.background) {
    host.background(async () => { await drain(host, tenant, now, result) })
    return { ...result, delivery: "idle" }
  }
  return drain(host, tenant, now, result)
}

async function drain(host: Runner, tenant: string, now: Date, result: Pick<TickResult, "job" | "staging">): Promise<TickResult> {
  const { policies, queue } = host
  let destination: CopyTarget | undefined
  try {
    const id = policies.deliveryDestination(tenant)
    if (!id) return { ...result, delivery: "disabled" }
    if (!queue.status(id, tenant).pending || host.signal?.aborted) return { ...result, delivery: "idle" }
    const { target, key } = host.destination(tenant, id)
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
    return { ...result, delivery: name ? "verified" : failed ? "failed" : "idle", name }
  } catch {
    return { ...result, delivery: "failed" }
  } finally { destination?.close?.() }
}
