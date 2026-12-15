import { BackupEngine, type BackupEngineDeps, type BackupJob, type RunTokens } from "../backup/engine"
import { scheduledResult } from "../backup/scheduler"
import { localStorageAccountName } from "../../shared/constants"
import type { LocalBlobStore } from "../storage/local-blob-store"
import type { CopyQueue, CopyTarget } from "./copies"
import type { SharedPolicies } from "./policy"
import { stageLocalCopy } from "./stage"

interface Runner {
  policies: SharedPolicies
  queue: CopyQueue
  store: LocalBlobStore
  // The host binds fetch to this primary and resolves only an approved destination for the tenant.
  fetch: BackupEngineDeps["fetch"]
  reader(tenant: string): RunTokens & { mode: "app-only"; registrationId: string }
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
    const id = policy.secondaryId
    staging = claim.secondaryUnavailable ? "unavailable" : id ? "skipped" : "disabled"
    try {
      const reader = host.reader(tenant)
      if (reader.mode !== "app-only" || !reader.registrationId) throw new Error("Backup Reader required")
      const engine = new BackupEngine({
        fetch: host.fetch,
        getToken: async () => { throw new Error("No delegated session on the managed runner") },
        unattendedTokens: () => reader,
        retentionDays: () => policy.retentionDays,
        stageSecondary: id ? async run => {
          staging = "failed"
          const { target, key } = host.destination(tenant, id)
          if (target.id !== id) throw new Error("Destination changed")
          await stageLocalCopy(host.store, queue, tenant, id, key)(run)
          staging = "queued"
        } : undefined,
      })
      job = await engine.waitForJob(engine.start({ tenantId: tenant, storageAccountName: localStorageAccountName(tenant),
        clientId: reader.registrationId, trigger: "scheduled", slot, scope: policy.scope }))
    } finally {
      policies.finish(tenant, token, job ? scheduledResult(job) : { status: "Failed", message: "Managed backup could not start" })
    }
  }

  const result = { job, staging }
  try {
    const id = policies.deliveryDestination(tenant)
    if (!id) return { ...result, delivery: "disabled" }
    const { target, key } = host.destination(tenant, id)
    if (target.id !== id) throw new Error("Destination changed")
    const name = await queue.deliverNext(target, tenant, now.getTime(), key)
    return { ...result, delivery: name ? "verified" : "idle", name }
  } catch {
    return { ...result, delivery: "failed" }
  }
}
