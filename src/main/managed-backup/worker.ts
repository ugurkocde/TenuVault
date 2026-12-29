import { managedAudit } from "./audit"
import { allowsAuditLog } from "../../shared/plans"
import { DEFAULT_SELECTION } from "../../shared/services/modules"
import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import { parseBackupName } from "../../shared/intune/backup-names"
import { isGuid } from "../../shared/security"
import { assertStorageAccountName } from "../../shared/storage-account"
import { localStorageAccountName } from "../../shared/constants"
import { copySummary, destinationSelection, selectedDestinations, unfinishedCopies, managedHandshake, MANAGED_PROTOCOL, MANAGED_SCHEMA, type CopyLocation, type ManagedAction, type ManagedStatus } from "../../shared/managed-backup"
import { BackupReaderError, BackupReaderService } from "../auth/backup-reader"
import { BackupKeys } from "../backup/keys"
import { isStableBackupFolder } from "../backup/lab-folder"
import { decodeToken, entitlementCurrent } from "../license/service"
import { handleLocalBlobRequest, localAccountFromUrl } from "../storage/blob-emulator"
import { LocalBlobStore } from "../storage/local-blob-store"
import { SecureStore } from "../storage/secure-store"
import { CopyQueue, recoveryLocation } from "./copies"
import { validCopyLocations } from "./locations"
import { SharedPolicies } from "./policy"
import { recordRequestError, type RequestStep, type WorkerPhase } from "./startup"
import { deliverManaged, managedResult, runManagedTick } from "./runner"
import { checkDestination, folderTarget, s3ErrorMessage, s3Target } from "./targets"

export { managedResult }

class DestinationError extends Error {}

function serviceS3Error(error: unknown) {
  if (error instanceof Error && error.name === "CredentialsProviderError") {
    return "AWS credentials were not found. Configure an AWS profile for the Windows service identity."
  }
  return s3ErrorMessage(error)
}

const serviceVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

// The updater writes beside the service host, outside the writable worker profile.
// Read on demand so staging and signature failures are visible without a restart.
export function readServiceUpdate(executable: string): ManagedStatus["lastUpdate"] {
  try {
    const { time, version, result } = JSON.parse(readFileSync(join(dirname(executable), "..", "update.json"), "utf8"))
    if (typeof time === "string" && Number.isFinite(Date.parse(time)) && typeof version === "string" &&
        (version === "" || serviceVersionPattern.test(version)) && (result === "updated" || result === "failed")) {
      return { time, version, result }
    }
  } catch { /* No update yet, or a concurrent replacement. */ }
}

export function startWorker(tenant: string, root: string, serviceVersion: string, publicKeys: readonly string[], master: Buffer) {
  const trusted = publicKeys.map(key => createPublicKey(key))
  const deployment: { account?: string; secondary?: CopyLocation; destinations?: CopyLocation[]; awsProfile?: string; awsConfigFile?: string } = JSON.parse(readFileSync(join(root, "deployment.json"), "utf8"))
  if ("access" in deployment) throw new Error("Unsupported service database")
  if (deployment.awsProfile) process.env.AWS_PROFILE = deployment.awsProfile
  if (deployment.awsConfigFile) process.env.AWS_CONFIG_FILE = deployment.awsConfigFile
  const local = localStorageAccountName(tenant)
  const account = deployment.account || local
  assertStorageAccountName(account)
  if (account.startsWith("tvlocal-") && account !== local) throw new Error("Unexpected local account")
  const locations = deployment.destinations ?? (deployment.secondary ? [deployment.secondary] : [])
  // Avoid network I/O on startup. A temporarily offline share must not stop scheduled backups.
  if (!validCopyLocations(locations)) throw new Error("Review deployment")
  const destinations = new Map<string, CopyLocation>()
  for (const location of locations) {
    // Preserve legacy encrypted destination IDs. JSON and encrypted queues never overlap.
    const json = location.kind === "s3" && location.format === "json"
    const binding = location.kind === "s3" && location.format === "encrypted" ? { ...location, format: undefined } : location
    const id = createHash("sha256").update((json ? "json:" : "") + tenant + JSON.stringify(binding, Object.keys(binding).sort())).digest("hex")
      .slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5")
    destinations.set(id, location)
  }
  const firstId = destinations.keys().next().value ?? null
  const destinationFor = (id?: string) => {
    const selected = id ?? (destinations.size === 1 ? firstId : null)
    if (!selected || !destinations.has(selected)) throw new Error("Destination unavailable.")
    return { id: selected, location: destinations.get(selected)! }
  }
  if (master.length !== 32) throw new Error("Service key unavailable")
  const state = new SecureStore(join(root, "state.bin"), {
    encrypt(text) {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", master, iv)
      cipher.setAAD(Buffer.from(tenant))
      return Buffer.concat([iv, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()])
    },
    decrypt(data) {
      const cipher = createDecipheriv("aes-256-gcm", master, data.subarray(0, 12))
      cipher.setAAD(Buffer.from(tenant))
      cipher.setAuthTag(data.subarray(-16))
      return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString()
    },
  })
  const db = new DatabaseSync(join(root, "managed.sqlite"))
  const savedSchema = Number(db.prepare("PRAGMA user_version").get()?.user_version)
  // Refuse a role-managed database even during an interrupted conversion or a rollback.
  if ((savedSchema > 2 && savedSchema !== MANAGED_SCHEMA) || db.prepare("SELECT 1 FROM sqlite_master WHERE name='access_history'").get()) {
    db.close()
    throw new Error("Unsupported service database")
  }
  const auditInstance = state.get("audit.instance") ?? randomBytes(16).toString("hex")
  if (!state.get("audit.instance")) state.set("audit.instance", auditInstance)
  // The host handshake identifies the current wire format. The SQLite version identifies
  // the oldest worker that can safely open the data. A binary-only update leaves deployment.json
  // untouched, so keep v2 readable even if the new worker runs before Windows finishes activation.
  // Only an explicit reinstall with the destinations array opts that deployment into multi-destination storage.
  const legacySingleDestination = savedSchema <= 2 && !deployment.destinations
  db.exec("PRAGMA auto_vacuum=FULL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS operations (actor TEXT, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP)")
  if (!db.prepare("PRAGMA table_info(operations)").all().some(column => column.name === "completed")) {
    db.exec("ALTER TABLE operations ADD COLUMN completed INTEGER")
  }
  const previous = JSON.parse(state.get("connection") ?? "null")
  const previousAccount = state.get("primary") ?? (previous?.storage?.kind === "local" ? local : previous?.storage?.storageAccountName)
  const keys = new BackupKeys(state)
  const store = new LocalBlobStore(join(root, "Backups"), keys.keyring())
  const queue = new CopyQueue(db, { legacySingleDestination })
  db.exec("DELETE FROM segments WHERE NOT EXISTS (SELECT 1 FROM copies WHERE name=batch AND payload IS NOT NULL)")
  const transferProblems = new Map<string, string>()
  const transfers = new Map<string, { controller: AbortController; task: Promise<void> }>()
  // A removed destination keeps its own pending work. It may be discarded, never redirected.
  const copyStatuses = () => [...new Set([...destinations.keys(), ...queue.pendingDestinations(tenant)])].map(id => {
    const current = queue.status(id, tenant)
    const location = destinations.get(id)
    return { ...current, destinationId: id, transferring: transfers.has(id),
      location: location && recoveryLocation(location), failed: location ? current.failed : current.pending,
      problem: current.failed ? transferProblems.get(id) : undefined }
  })
  const proof = (token?: string) => {
    const payload = decodeToken(token ?? state.get("entitlement") ?? "", trusted)
    const now = Date.now()
    if (!payload || payload.tenantId !== tenant || !["pro", "msp"].includes(payload.plan)
      || !entitlementCurrent(payload, now, Number(state.get("seen") ?? 0))) return null
    return payload
  }
  const access = (actor: string, runner = false) => new SharedPolicies(db, {
    authorize: (id, operation) => {
      if (id !== tenant || (operation === "claim" && !runner)) throw new Error("Operation not allowed")
      return actor
    },
    plan: () => proof()?.plan ?? null,
    enrolled: (_, id) => destinations.has(id),
  })
  const policies = access("service", true)
  db.exec(`PRAGMA user_version=${legacySingleDestination ? 2 : MANAGED_SCHEMA}`)
  if (previousAccount !== account) {
    // Pause before publishing the new binding so a crash cannot enable an unattended run.
    policies.pauseForStorageChange(tenant)
    state.setMany({ primary: account }, ["connection", "savedKey", "lastSuccess", "last"])
  }
  // Keep the most recent known success across an upgrade, even if the next check fails.
  if (!state.get("lastSuccess")) {
    const last = JSON.parse(state.get("last") ?? "null")
    if (last?.status === "Completed" && last.backup) state.set("lastSuccess", JSON.stringify(last))
  }
  const keySaved = () => state.get("savedKey") === keys.fingerprint()
  const reader = new BackupReaderService(state, { services: () => policies.read(tenant)?.policy.selection ?? DEFAULT_SELECTION })
  // Never replay an ambiguous commit. Retire only that slot and allow later occurrences.
  if (db.prepare("UPDATE schedule_claims SET token=NULL,next_try=NULL WHERE token IS NOT NULL").run().changes) {
    state.set("interrupted", new Date().toISOString())
  }
  let interrupted = !!state.get("interrupted")
  let running = false
  let lastTick: string | undefined
  const shutdown = new AbortController()
  const serviceReader = (id: string) => {
    const status = reader.status(id)
    const tokens = status && reader.tokens({ tenantId: id, clientId: status.clientId, trigger: "scheduled", storageAccountName: account })
    if (!tokens || tokens.mode !== "app-only" || !tokens.registrationId) throw new Error("Verify Backup Reader")
    return { ...tokens, mode: "app-only" as const, registrationId: tokens.registrationId }
  }
  const serviceFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, shutdown.signal]) : shutdown.signal })
    const url = new URL(request.url)
    if (localAccountFromUrl(url) === local && account === local) return handleLocalBlobRequest(store, request)
    if (url.protocol !== "https:" || !(url.hostname === "graph.microsoft.com" || (account !== local && url.hostname === account + ".blob.core.windows.net"))) throw new Error("Unexpected service endpoint")
    return fetch(request, { redirect: "error" })
  }
  // managedAudit validates the account bound to each encrypted queue item.
  const auditFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, shutdown.signal]) : shutdown.signal })
    const url = new URL(request.url)
    if (localAccountFromUrl(url) === local) return handleLocalBlobRequest(store, request)
    if (!/^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.origin)) throw new Error("Unexpected audit endpoint")
    return fetch(request, { redirect: "error" })
  }
  const audit = managedAudit(state, tenant, account, serviceVersion, auditFetch, () => serviceReader(tenant))
  const background = (id: string, work: (signal: AbortSignal) => Promise<void>) => {
    if (transfers.has(id)) return
    const controller = new AbortController()
    const task = work(AbortSignal.any([controller.signal, shutdown.signal])).finally(() => transfers.delete(id))
    transfers.set(id, { controller, task })
  }
  const runner: Parameters<typeof runManagedTick>[0] = {
    policies, account, store, queue, signal: shutdown.signal, keys: () => keys.existingKeyring(),
    key: () => keys.keyring()[0]!, background,
    onDelivery: (id, error) => {
      const problem = destinations.get(id)?.kind === "s3" && serviceS3Error(error)
      if (problem) transferProblems.set(id, problem)
      else transferProblems.delete(id)
    },
    reader: serviceReader, fetch: serviceFetch,
    audit: audit.callbacks,
    destination: (_, id, signal) => {
      const { location } = destinationFor(id)
      const target = location.kind === "folder" ? folderTarget(id, location.root) : s3Target({ ...location, id }, undefined, signal)
      return { target, key: keys.keyring()[0]! }
    },
  }
  let delivery: Promise<void> | undefined
  const tick = async () => {
    if (running) return
    lastTick = new Date().toISOString()
    delivery ??= audit.retry().finally(() => { delivery = undefined })
    const entitlement = proof()
    if (!entitlement) return
    running = true
    try {
      const now = Date.now()
      if (now - Number(state.get("seen") ?? 0) > 3600_000) state.set("seen", String(now))
      const result = await runManagedTick({
        ...runner, archiveIntuneAudit: id => id === tenant && allowsAuditLog(entitlement.plan, entitlement.auditLog),
      }, tenant, new Date(now))
      lastTick = new Date().toISOString()
      delivery ??= audit.retry().finally(() => { delivery = undefined })
      const last = result.reconciled
        ? { time: parseBackupName(result.reconciled.folder)!.timestamp, status: result.reconciled.status, backup: result.reconciled.missing ? undefined : result.reconciled.folder }
        : result.job && { time: lastTick, status: managedResult(result.job), backup: result.job.backupFolder, staging: result.staging }
      if (last) {
        const record = JSON.stringify(last)
        state.setMany({ last: record, ...(last.status === "Completed" && last.backup ? { lastSuccess: record } : {}) })
      }
    } catch {
      state.set("last", JSON.stringify({ time: new Date().toISOString(), status: "Check service identity, storage and license" }))
    } finally { running = false }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  const activate = () => {
    if (timer) return
    timer = setInterval(() => void tick().catch(() => undefined), 60_000)
    timer.unref()
    void tick().catch(() => undefined)
  }
  const stop = async () => {
    clearInterval(timer)
    shutdown.abort()
    while (running) await new Promise(resolve => setTimeout(resolve, 100))
    await Promise.all([...transfers.values()].map(item => item.task))
    await delivery
    db.close()
  }
  const dispatch = async (actor: string, input: { token?: string; request: ManagedAction }, mark?: (step: RequestStep) => void) => {
    mark?.("caller")
    if (!/^S-1-[0-9-]+$/.test(actor)) throw new Error("Missing caller")
    const { request, token } = input
    mark?.("entitlement")
    if (token && token !== state.get("entitlement")) {
      const incoming = proof(token), current = decodeToken(state.get("entitlement") ?? "", trusted)
      if (incoming && Number.isFinite(incoming.iat) && (!current || !Number.isFinite(current.iat)
        || incoming.iat > current.iat || (incoming.iat === current.iat && incoming.exp > current.exp))) state.set("entitlement", token)
    }
    mark?.("access")
    const operator = access(actor)
    mark?.("authorize")
    const action = request.action
    if (action !== "read" && action !== "discard" && action !== "recoverAudit" && !proof(token)) throw new Error("Activate Pro or Enterprise on this tenant first.")
    const operation = action !== "read" && !(action === "index" && request.before) && db.prepare("INSERT INTO operations(actor,action) VALUES(?,?)").run(actor, action)
    mark?.("execute")
    let recoveryFailed: number | undefined
    let file: string | undefined
    let index
    if (action === "index") {
      const { id, location } = destinationFor(request.destinationId)
      index = queue.recoveryPage(id, tenant, location, request.before)
    } else if (action === "certificate") {
      file = reader.prepare(tenant, hostname()).certificatePem
    } else if (action === "cancelRenewal") {
      reader.cancelRenewal(tenant)
    } else if (action === "verify") {
      await reader.verify(tenant, request.clientId, { renewal: !!reader.status(tenant)?.renewalPending })
    } else if (action === "recovery") {
      file = keys.exportRecoveryKey()
    } else if (action === "saved") {
      state.set("savedKey", keys.fingerprint())
    } else if (action === "acknowledge") {
      // An interrupted slot may already have committed. Never run it twice on restart.
      if (running || !interrupted) throw new Error("No interrupted slot")
      state.delete("interrupted")
      interrupted = false
    } else if (action === "recoverAudit") {
      await delivery
      recoveryFailed = (await audit.recoverToCurrent()).failed
    } else if (action === "retryCopies") {
      const { id } = destinationFor(request.destinationId)
      if (!policies.deliveryDestinations(tenant).includes(id)) throw new Error("Destination unavailable.")
      if (transfers.has(id) || running) throw new Error("Wait for the current transfer.")
      queue.retry(id, tenant)
      background(id, async signal => { await deliverManaged({ ...runner, signal }, tenant, id, new Date()) })
    } else if (action === "discard") {
      const current = operator.read(tenant)
      const statuses = copyStatuses()
      const id = request.destinationId ?? (statuses.length === 1 ? statuses[0]?.destinationId : undefined)
      if (!current || current.revision !== request.expected || !id || !statuses.some(c => c.destinationId === id) ||
          running || request.pending !== unfinishedCopies(queue.status(id, tenant))) throw new Error("Policy changed. Reload before discarding.")
      const active = transfers.get(id)
      if (active) {
        active.controller.abort()
        await active.task
      }
      if (running || transfers.has(id) || request.pending !== unfinishedCopies(queue.status(id, tenant))) throw new Error("Policy changed. Reload before discarding.")
      db.exec("BEGIN IMMEDIATE")
      try {
        operator.save(tenant, current.revision, { ...current.policy, ...destinationSelection(current.available.filter(other => other !== id)) })
        queue.abandon(id, tenant, false)
        db.exec("COMMIT")
        transferProblems.delete(id)
      } catch (error) { db.exec("ROLLBACK"); throw error }
    } else if (action === "save") {
      const ids = selectedDestinations(request.policy)
      const checkIdle = () => {
        if (running) throw new Error("Policy changed. Reload after the run finishes.")
        if (ids.some(id => !destinations.has(id)) || queue.pendingDestinations(tenant).some(id => !ids.includes(id))) {
          throw new Error("Destination unavailable. Finish or discard pending transfers first.")
        }
      }
      checkIdle()
      if (request.policy.schedule.enabled && reader.status(tenant)?.state !== "verified") throw new Error("Verify the service certificate first.")
      const needsKey = local === account || ids.some(id => {
        const location = destinations.get(id)!
        return location.kind === "folder" || location.format !== "json"
      })
      if (request.policy.schedule.enabled && needsKey && !keySaved()) throw new Error("Save the service recovery key first.")
      const approved = operator.read(tenant)?.available ?? []
      // Resolve junctions and alternate names only when adding folders. An offline
      // share must not prevent an operator pausing the schedule or removing a target.
      if (ids.some(id => !approved.includes(id) && destinations.get(id)?.kind === "folder")) {
        const selected = ids.map(id => destinations.get(id)!)
        const primary = join(root, "Backups")
        try {
          if (!validCopyLocations(selected, true) || (local === account && selected.some(item => item.kind === "folder" &&
            (isStableBackupFolder(item.root, primary) || isStableBackupFolder(primary, item.root))))) {
            throw new DestinationError("Choose separate folders for the primary backup and each copy.")
          }
        } catch (error) {
          if (error instanceof DestinationError) throw error
          throw new DestinationError("Destination unavailable. Check access for the Windows service identity.")
        }
      }
      for (const id of ids) {
        if (approved.includes(id)) continue
        const { location } = destinationFor(id)
        try {
          const target = location.kind === "folder" ? folderTarget(id, location.root) : s3Target({ ...location, id }, undefined, AbortSignal.timeout(45_000))
          try { await checkDestination(target) } finally { target.close?.() }
        } catch (error) {
          const reason = location.kind === "s3" ? serviceS3Error(error) : undefined
          throw new DestinationError(reason ?? "Destination unavailable. Check access for the Windows service identity.")
        }
      }
      // A scheduled run may have started and finished during an asynchronous destination probe.
      // Keep this check and the revision-guarded write synchronous with respect to the runner.
      checkIdle()
      operator.save(tenant, request.expected, request.policy)
      // Publish only the configured desktop registration. The service reader is a separate identity.
      const connection = request.connection
      if (connection && isGuid(connection.clientId)) {
        const published = JSON.parse(state.get("connection") ?? "null")?.storage
        const storage = connection.storage
        const azure = storage?.kind === "azure" && storage.storageAccountName === account && isGuid(storage.subscriptionId) && typeof storage.resourceGroupName === "string"
          ? { kind: "azure", storageAccountName: account, subscriptionId: storage.subscriptionId, resourceGroupName: storage.resourceGroupName, location: String(storage.location ?? "").slice(0, 64) }
          : published?.kind === "azure" && published.storageAccountName === account ? published : undefined
        state.set("connection", JSON.stringify({ clientId: connection.clientId, name: String(connection.name).slice(0, 128),
          storage: account === local ? { kind: "local" } : azure }))
      }
    } else if (action !== "read") throw new Error("Unknown request")
    if (operation) db.prepare("UPDATE operations SET completed=1 WHERE rowid=?").run(operation.lastInsertRowid)
    mark?.("policy")
    const current = operator.read(tenant)
    mark?.("reader")
    const identity = reader.status(tenant)
    mark?.("license")
    const license = proof()
    mark?.("copies")
    const copies = copySummary(copyStatuses())
    const location = locations[0]
    mark?.("staging")
    const stagingPending = queue.waiting(tenant)
    mark?.("key")
    const savedKey = keySaved()
    mark?.("status")
    const status: ManagedStatus = {
      account, connection: JSON.parse(state.get("connection") ?? "null") ?? undefined, revision: current?.revision ?? 0, policy: current?.policy, actor: current?.actor,
      reader: identity ? { state: identity.state, clientId: identity.clientId, notAfter: identity.notAfter, renewal: identity.renewalPending } : undefined,
      serviceVersion, protocolVersion: MANAGED_PROTOCOL, schemaVersion: MANAGED_SCHEMA, lastTick, lastUpdate: readServiceUpdate(process.execPath),
      lastSuccess: JSON.parse(state.get("lastSuccess") ?? "null") ?? undefined,
      operations: db.prepare(`SELECT actor,action,time,completed FROM operations
        WHERE action IN ('index','recovery','saved','save','discard','certificate','verify','cancelRenewal','retryCopies','recoverAudit','acknowledge')
        ORDER BY rowid DESC LIMIT 10`).all().map(row => ({
        actor: String(row.actor), action: String(row.action), time: String(row.time).replace(" ", "T") + "Z", completed: !!row.completed,
      })),
      savedKey, secondaryId: firstId,
      destination: location?.kind === "folder" ? location.root : location ? "s3://" + location.bucket + "/" + location.prefix : undefined,
      auditInstance, auditLatest: state.get("audit.latest") ?? undefined, auditFailures: audit.failures(), auditGaps: audit.gaps(),
      recoveryFailed, auditFailure: audit.failure(), auditPending: audit.pending(), stagingPending,
      transferring: transfers.size > 0, copies, pending: unfinishedCopies(copies),
      last: JSON.parse(state.get("last") ?? "null") ?? undefined, interrupted, running,
      expires: license ? new Date(license.exp * 1000).toISOString() : undefined,
    }
    return { status, file, index }
  }
  return { dispatch, stop, activate }
}

export async function serveWorker(tenant: string, root: string, version: string, publicKeys: readonly string[],
  pipe: NodeJS.ReadWriteStream, mark?: (phase: WorkerPhase) => void) {
  let dispatch: ReturnType<typeof startWorker> | undefined
  let master: Buffer | undefined
  // The host preserves the client's UTF-8 bytes, including any leading byte order mark.
  const decoder = new TextDecoder("utf-8", { fatal: true })
  try {
    mark?.("waiting for key")
    for await (const line of createInterface({ input: pipe, crlfDelay: Infinity })) {
      if (!master) {
        if (!line.startsWith("TVS1 ")) throw new Error("Unsupported service protocol")
        master = Buffer.from(line.slice(5), "base64")
        if (master.length !== 32) throw new Error("Invalid service key")
        mark?.("key received")
        pipe.write("TVS1 READY\n")
        mark?.("waiting for handshake")
        continue
      }
      if (!dispatch) {
        mark?.("handshake")
        const expected = managedHandshake(version)
        if (line !== expected) throw new Error("Incompatible service host")
        dispatch = startWorker(tenant, root, version, publicKeys, master)
        pipe.write(expected + "\n")
        dispatch.activate()
        mark?.("ready")
        continue
      }
      const [sequence, actor, body, extra] = line.split(" ")
      const validSequence = sequence && /^\d+$/.test(sequence)
      let step: RequestStep = "frame"
      let action: unknown
      try {
        if (!validSequence) throw new Error("Missing request ID")
        if (!actor || !body || extra !== undefined) throw new Error("Invalid request frame")
        step = "decode"
        const text = decoder.decode(Buffer.from(body, "base64"))
        step = "parse"
        const input = JSON.parse(text)
        action = input?.request?.action
        const data = await dispatch.dispatch(actor, input, phase => { step = phase })
        step = "serialize"
        const response = JSON.stringify(data)
        step = "reply"
        pipe.write(sequence + " " + response + "\n")
      } catch (error) {
        recordRequestError(root, action, step, error)
        if (!validSequence) throw error
        const detail = error instanceof BackupReaderError || error instanceof DestinationError ? error.message.slice(0, 2048) : error instanceof Error && /^(Activate Pro|Policy changed|Verify the service|Save the service|Check tenant|Invalid retention|Destination unavailable|Wait for the current transfer|No interrupted slot)/.test(error.message)
          ? error.message : "The service could not complete this operation. Check the tenant, certificate and permissions."
        pipe.write(sequence + " " + JSON.stringify({ error: detail }) + "\n")
      }
    }
    if (!dispatch) throw new Error("Host closed input during startup")
  } finally { await dispatch?.stop() }
}
