import { randomUUID } from "node:crypto"
import { projectEntry } from "~/lib/audit/projection"
import { ServiceError } from "./access"
import type { AuditLogEntry } from "~/lib/audit/types"
import type { Activity } from "../../shared/managed-access"
import { MAX_DESKTOP_AUDIT_BYTES } from "../../shared/managed-backup"
import { auditFacts } from "../api/audit-coverage"
import { AuditSink } from "../api/audit-sink"
import { backupAudit, reconcileBackupAudit } from "../backup/audit"
import type { BackupEngineDeps, RunTokens } from "../backup/engine"
import { BACKUP_RUN_RECORD_FILE, localStorageAccountName } from "../../shared/constants"
import { backupStoragePath } from "../../shared/backup-storage"
import { isBackupName } from "../../shared/intune/backup-names"
import { AuditConflictError, AuditStorageService } from "~/lib/audit/storage"
import { validEntry, readyForDelivery, quarantineDamagedEvents, moveEvent, pendingEvents, queuedAccounts, setAuditOutboxStore } from "~/lib/audit/outbox"
import { AuditEventType, AuditResult, AuditSeverity } from "~/lib/audit/types"
import type { KeyValueStore } from "../storage/secure-store"

const warn = () => console.warn("[audit] Service audit delivery requires attention")

/** The service runs one worker process per tenant. Its encrypted store owns the retry queue. */
export function managedAudit(store: KeyValueStore, tenant: string, account: string, version: string,
  fetch: BackupEngineDeps["fetch"], reader: () => RunTokens) {
  setAuditOutboxStore(store)
  const local = account === localStorageAccountName(tenant)
  const token = async (target: string, registration?: string) => {
    if (target === localStorageAccountName(tenant)) return ""
    if (!/^[a-z0-9]{3,24}$/.test(target)) throw new Error("Invalid storage account")
    const tokens = reader()
    if (!registration || tokens.registrationId !== registration) throw new Error("Backup Reader required")
    return tokens.storage()
  }
  const sink = new AuditSink({
    onDelivery: (_account, _entry, error) => {
      if (!error) try { store.set("audit.latest", new Date().toISOString()) } catch { warn() }
    },
    store, serviceWorker: true, bind: () => undefined,
    transport: async (target, entry) => {
      if (entry.user.tenantId !== tenant) throw new Error("Unexpected local account")
      return new AuditStorageService({ storageAccountName: target, accessToken: await token(target,
        entry.job?.registrationId ?? (entry.details?.serviceAction && target === account && !local ? reader().registrationId : undefined)),
        provisionContainer: target === localStorageAccountName(tenant), fetch })
    },
  })
  const actor = { id: "service", name: "Backup Reader service principal", email: "" }
  const callbacks: Pick<BackupEngineDeps, "onStarted" | "onFinished"> = {
    onStarted(job, request, tokens) {
      const { binding, input, stamp } = backupAudit(job, request, tokens, actor, version)
      try { sink.checkpointBackup(binding, { ...input, details: { source: "windows-service" } }, stamp) } catch { warn() }
      void sink.record(binding, { ...input, eventType: AuditEventType.BACKUP_STARTED, action: "Start backup",
        severity: AuditSeverity.INFO, result: AuditResult.SUCCESS,
        job: { ...input.job, status: "pending", reason: undefined },
        details: { source: "windows-service", outcome: "started" },
      }, { id: "start-" + job.id, timestamp: job.startTime }).catch(warn)
    },
    onFinished(job, request, tokens) {
      const { binding, input, stamp } = backupAudit(job, request, tokens ?? reader(), actor, version)
      void sink.record(binding, { ...input, details: { source: "windows-service" } }, stamp).catch(warn)
    },
  }
  sink.recover()
  let tail = Promise.resolve()
  const enqueue = <T>(work: () => Promise<T>) => {
    const result = tail.then(work)
    tail = result.then(() => undefined, warn)
    return result
  }
  async function retry(all = false) {
    let damaged = 0
    try {
      let unknown = false
      damaged = quarantineDamagedEvents(account => { if (!account) unknown = true })
      if (damaged) auditFacts(store).gap(tenant, "queue", unknown ? null : damaged)
      await sink.recoverBackups(async (binding, entry) => {
        const access = await token(binding.storageAccountName, entry.job?.registrationId)
        const read = async (folder: string, file = "metadata.json") => {
          if (!isBackupName(folder)) return new Response(null, { status: 404 })
          return fetch(`https://${binding.storageAccountName}.blob.core.windows.net/${backupStoragePath(folder + "/" + file)}`, {
            headers: { Authorization: `Bearer ${access}`, "x-ms-version": "2021-12-02", "x-ms-date": new Date().toUTCString() },
            signal: AbortSignal.timeout(15000),
          })
        }
        return reconcileBackupAudit(entry, () => read(entry.resource.id), read, folder => read(folder, BACKUP_RUN_RECORD_FILE))
      })
      await sink.retry(all)
    } catch { warn() }
    return damaged
  }
  async function recoverToCurrent() {
    let failed = await retry(true)
    // A checkpoint whose old manifest cannot be read retains its uncertain outcome.
    await sink.recoverBackups(async (_binding, entry) => entry)
    // Visit the destination first so a failed move cannot be counted again in this pass.
    const sources = queuedAccounts().filter(source => source !== account)
    for (const originalAccount of [account, ...sources]) {
      for (const entry of pendingEvents(originalAccount)) {
        if (entry.user.tenantId !== tenant || !readyForDelivery(entry)) continue
        try {
          const tokens = local ? undefined : reader()
          const service = new AuditStorageService({ storageAccountName: account, fetch,
            provisionContainer: local, accessToken: tokens ? await tokens.storage() : "" })
          const moved = originalAccount === account ? entry : {
            ...entry, details: { ...entry.details, originalAccount: entry.details?.originalAccount ?? originalAccount },
          }
          // Persist the new destination before the first PUT. A lost response must
          // never send this event back to its previous storage on a later tick.
          if (originalAccount !== account) moveEvent(originalAccount, account, moved)
          if (tokens?.registrationId && entry.job?.producer === "backup-reader" && tokens.registrationId !== entry.job.registrationId) {
            await service.deliverReaderAsAdmin(moved, { ...actor, id: tokens.auditUser?.id ?? "" })
          } else await service.deliver(moved)
          try { store.set("audit.latest", new Date().toISOString()) } catch { warn() }
        } catch { failed++ }
      }
    }
    return { failed }
  }
  return {
    callbacks,
    async desktop(input: AuditLogEntry, windowsSid: string) {
      if (!validEntry(input) || input.user.tenantId !== tenant || Buffer.byteLength(JSON.stringify(input)) > MAX_DESKTOP_AUDIT_BYTES ||
        !/^[a-zA-Z0-9-]{1,128}$/.test(input.id) || !Number.isFinite(Date.parse(input.timestamp)) ||
        new Date(input.timestamp).toISOString() !== input.timestamp || Date.parse(input.timestamp) < Date.UTC(2000, 0) ||
        Date.parse(input.timestamp) > Date.now() + 300000 || input.details?.source === "windows-service" ||
        input.details?.serviceAction !== undefined || ["Change service access", "Windows service activity"].includes(input.action) ||
        input.job?.producer !== "backup-reader" && [input.user.name, input.user.id, input.user.email].some(value =>
          /^(service|system|windows service|backup reader|desktop backup reader|backup reader service principal|cloud managed identity|tenuvault cloud backup|system@tenuvault.com|S-1-[0-9-]+)$/i.test(String(value).trim()))) throw new ServiceError("invalid")
      const entry = projectEntry({ ...input, windowsSid, desktopReceivedAt: new Date().toISOString(),
        user: input.job?.producer === "backup-reader"
          ? { tenantId: tenant, id: "desktop", name: "Desktop Backup Reader", email: "" } : input.user,
        details: { ...input.details, source: "desktop" },
        job: input.job && { ...input.job, producer: "desktop", producerPrincipalId: undefined, deliveredByPrincipalId: undefined,
          registrationId: undefined } })
      // Immutable PUT verifies duplicate event IDs. The desktop retains its encrypted
      // outbox entry until the service confirms delivery.
      const storage = new AuditStorageService({ storageAccountName: account, fetch, provisionContainer: local,
        accessToken: local ? "" : await reader().storage() })
      try { await storage.deliver(entry, false) }
      catch (error) {
        if (error instanceof AuditConflictError) throw new ServiceError("invalid")
        throw error
      }
    },
    activity(event: Activity) {
      const success = event.result === "succeeded"
      const user = { id: event.actor, name: event.actor, email: "" }
      return sink.record({ tenantId: tenant, storageAccountName: account, user }, {
        eventType: event.result === "refused" ? AuditEventType.SECURITY_PERMISSION_DENIED : AuditEventType.CONFIG_UPDATED,
        action: event.detail.added ? "Change service access" : "Windows service activity",
        resource: { type: "configuration", id: tenant, name: "Windows service" },
        severity: success ? AuditSeverity.INFO : AuditSeverity.WARNING,
        result: success ? AuditResult.SUCCESS : AuditResult.FAILURE,
        details: { source: "windows-service", serviceAction: event.action, outcome: event.result, count: event.count, ...event.detail },
      }, { id: randomUUID(), timestamp: event.time }).catch(warn)
    },
    gaps: () => auditFacts(store).gaps(tenant).filter(row => row.source === "device" || row.source === "queue"),
    failures: () => sink.failureRanges(tenant).map(row => ({ ...row, source: "windows-service" as const })),
    failure: () => {
      const notice = sink.failure(tenant)
      return notice && { ...notice, source: "windows-service" as const }
    },
    pending: () => {
      try { return sink.pendingForTenant(tenant) } catch { return null }
    },
    retry: () => enqueue(async () => { await retry() }),
    recoverToCurrent: () => enqueue(recoverToCurrent),
  }
}
