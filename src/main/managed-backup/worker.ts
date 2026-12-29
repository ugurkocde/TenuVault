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
import { unfinishedCopies, managedHandshake, MANAGED_PROTOCOL, MANAGED_SCHEMA, type CopyLocation, type ManagedAction, type ManagedStatus } from "../../shared/managed-backup"
import { BackupReaderError, BackupReaderService } from "../auth/backup-reader"
import { BackupKeys } from "../backup/keys"
import { decodeToken, entitlementCurrent } from "../license/service"
import { handleLocalBlobRequest, localAccountFromUrl } from "../storage/blob-emulator"
import { LocalBlobStore } from "../storage/local-blob-store"
import { SecureStore } from "../storage/secure-store"
import { CopyQueue, recoveryLocation } from "./copies"
import { SharedPolicies } from "./policy"
import { recordRequestError, type RequestStep, type WorkerPhase } from "./startup"
import { managedResult, runManagedTick } from "./runner"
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
  const deployment: { account?: string; secondary?: CopyLocation; awsProfile?: string; awsConfigFile?: string } = JSON.parse(readFileSync(join(root, "deployment.json"), "utf8"))
  if (deployment.awsProfile) process.env.AWS_PROFILE = deployment.awsProfile
  if (deployment.awsConfigFile) process.env.AWS_CONFIG_FILE = deployment.awsConfigFile
  const local = localStorageAccountName(tenant)
  const account = deployment.account || local
  assertStorageAccountName(account)
  if (account.startsWith("tvlocal-") && account !== local) throw new Error("Unexpected local account")
  const location = deployment.secondary
  const json = location?.kind === "s3" && location.format === "json"
  // The original S3 deployment schema always meant encrypted. Keep its identity
  // when the installer names that mode explicitly, but never redirect it to JSON.
  const binding = location?.kind === "s3" && location.format === "encrypted" ? { ...location, format: undefined } : location
  // A downgraded worker can parse this deployment but cannot write JSON. Isolate
  // its calculated destination ID so it cannot append .tvc files to this index.
  const destinationId = binding ? createHash("sha256").update((json ? "json:" : "") + tenant + JSON.stringify(binding, Object.keys(binding).sort())).digest("hex")
    .slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5") : null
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
  const auditInstance = state.get("audit.instance") ?? randomBytes(16).toString("hex")
  if (!state.get("audit.instance")) state.set("audit.instance", auditInstance)
  const db = new DatabaseSync(join(root, "managed.sqlite"))
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) > MANAGED_SCHEMA) throw new Error("Unsupported service database")
  db.exec("PRAGMA auto_vacuum=FULL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS operations (actor TEXT, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP)")
  if (!db.prepare("PRAGMA table_info(operations)").all().some(column => column.name === "completed")) {
    db.exec("ALTER TABLE operations ADD COLUMN completed INTEGER")
  }
  const previous = JSON.parse(state.get("connection") ?? "null")
  const previousAccount = state.get("primary") ?? (previous?.storage?.kind === "local" ? local : previous?.storage?.storageAccountName)
  const keys = new BackupKeys(state)
  const store = new LocalBlobStore(join(root, "Backups"), keys.keyring())
  const queue = new CopyQueue(db)
  db.exec("DELETE FROM segments WHERE NOT EXISTS (SELECT 1 FROM copies WHERE name=batch AND payload IS NOT NULL)")
  let transferProblem: string | undefined
  // Reinstallation may replace the configured location. Old work stays bound to its destination.
  const copyStatus = () => {
    const current = destinationId ? queue.status(destinationId, tenant) : { pending: 0, failed: 0, needsAttention: 0 }
    const problem = current.failed ? transferProblem : undefined
    for (const id of queue.pendingDestinations(tenant)) {
      if (id === destinationId) continue
      const old = queue.status(id, tenant)
      current.needsAttention += old.needsAttention
      current.failed += old.pending
      current.pending += old.pending
    }
    return { ...current, ...(location && { location: recoveryLocation(location) }), ...(problem && { problem }) }
  }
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
    enrolled: (_, id) => id === destinationId,
  })
  const policies = access("service", true)
  db.exec(`PRAGMA user_version=${MANAGED_SCHEMA}`)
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
  let transfer: Promise<void> | undefined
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
  let controller = new AbortController()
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
      if (!transfer) controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, shutdown.signal])
      const result = await runManagedTick({
        policies, account, store, queue, signal, keys: () => keys.existingKeyring(),
        key: () => keys.keyring()[0]!,
        background: work => {
          if (!transfer) transfer = work().finally(() => { transfer = undefined })
        },
        onDelivery: error => {
          if (location?.kind === "s3") transferProblem = serviceS3Error(error)
        },
        reader: serviceReader, fetch: serviceFetch,
        audit: audit.callbacks,
        archiveIntuneAudit: id => id === tenant && allowsAuditLog(entitlement.plan, entitlement.auditLog),
        destination: (_, id) => {
          if (!location || id !== destinationId) throw new Error("Review deployment")
          const target = location.kind === "folder" ? folderTarget(id, location.root) : s3Target({ ...location, id }, undefined, signal)
          return { target, key: keys.keyring()[0]! }
        },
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
    await transfer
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
      if (!location || !destinationId) throw new Error("Destination unavailable.")
      index = queue.recoveryPage(destinationId, tenant, location, request.before)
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
      if (!destinationId || transfer || running) throw new Error("Wait for the current transfer.")
      queue.retry(destinationId, tenant)
      void tick().catch(() => undefined)
    } else if (action === "discard") {
      const current = operator.read(tenant)
      if (!running && transfer && current?.revision === request.expected && request.pending === unfinishedCopies(copyStatus())) {
        controller.abort()
        await transfer
      }
      if (!current || current.revision !== request.expected || running || transfer ||
          request.pending !== unfinishedCopies(copyStatus())) throw new Error("Policy changed. Reload before discarding.")
      db.exec("BEGIN IMMEDIATE")
      try {
        operator.save(tenant, current.revision, { ...current.policy, secondaryId: null })
        for (const id of queue.pendingDestinations(tenant)) queue.abandon(id, tenant, false)
        db.exec("COMMIT")
        transferProblem = undefined
      } catch (error) { db.exec("ROLLBACK"); throw error }
    } else if (action === "save") {
      if (running) throw new Error("Policy changed. Reload after the run finishes.")
      if (queue.pendingDestinations(tenant).some(id => id !== request.policy.secondaryId)) throw new Error("Destination unavailable. Finish or discard pending transfers first.")
      if (request.policy.schedule.enabled && reader.status(tenant)?.state !== "verified") throw new Error("Verify the service certificate first.")
      const needsKey = local === account || (request.policy.secondaryId && !json)
      if (request.policy.schedule.enabled && needsKey && !keySaved()) throw new Error("Save the service recovery key first.")
      if (location && destinationId && request.policy.secondaryId === destinationId && operator.read(tenant)?.policy.secondaryId !== destinationId) {
        try {
          const target = location.kind === "folder" ? folderTarget(destinationId, location.root) : s3Target({ ...location, id: destinationId }, undefined, AbortSignal.timeout(45_000))
          try { await checkDestination(target) } finally { target.close?.() }
        } catch (error) {
          const reason = location.kind === "s3" ? serviceS3Error(error) : undefined
          throw new DestinationError(reason ?? "Destination unavailable. Check access for the Windows service identity.")
        }
        if (running) throw new Error("Policy changed. Reload after the run finishes.")
      }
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
    const copies = copyStatus()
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
      savedKey, secondaryId: destinationId,
      destination: location?.kind === "folder" ? location.root : location ? "s3://" + location.bucket + "/" + location.prefix : undefined,
      auditInstance, auditLatest: state.get("audit.latest") ?? undefined, auditFailures: audit.failures(), auditGaps: audit.gaps(),
      recoveryFailed, auditFailure: audit.failure(), auditPending: audit.pending(), stagingPending,
      transferring: !!transfer, copies, pending: unfinishedCopies(copies),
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
