import { DEFAULT_SELECTION } from "../../shared/services/modules"
import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { hostname } from "node:os"
import { join } from "node:path"
import { isGuid } from "../../shared/security"
import { assertStorageAccountName } from "../../shared/storage-account"
import { localStorageAccountName } from "../../shared/constants"
import type { CopyLocation, ManagedAction, ManagedStatus } from "../../shared/managed-backup"
import { BackupReaderError, BackupReaderService } from "../auth/backup-reader"
import { BackupKeys } from "../backup/keys"
import { decodeToken, entitlementCurrent } from "../license/service"
import { handleLocalBlobRequest, localAccountFromUrl } from "../storage/blob-emulator"
import { LocalBlobStore } from "../storage/local-blob-store"
import { SecureStore } from "../storage/secure-store"
import { CopyQueue } from "./copies"
import { SharedPolicies } from "./policy"
import { runManagedTick } from "./runner"
import { checkDestination, folderTarget, s3Target } from "./targets"

declare const __TENUVAULT_LICENSE_KEYS_JSON__: string
const trusted = (JSON.parse(__TENUVAULT_LICENSE_KEYS_JSON__) as string[]).map(key => createPublicKey(key))
const tenant = process.argv[2]!
if (!isGuid(tenant) || tenant !== tenant.toLowerCase()) throw new Error("Invalid service tenant")
const deployment: { account?: string; secondary?: CopyLocation; awsProfile?: string; awsConfigFile?: string } = JSON.parse(readFileSync("deployment.json", "utf8"))
if (deployment.awsProfile) process.env.AWS_PROFILE = deployment.awsProfile
if (deployment.awsConfigFile) process.env.AWS_CONFIG_FILE = deployment.awsConfigFile
const local = localStorageAccountName(tenant)
const account = deployment.account || local
assertStorageAccountName(account)
if (account.startsWith("tvlocal-") && account !== local) throw new Error("Unexpected local account")
const location = deployment.secondary
const destinationId = location ? createHash("sha256").update(tenant + JSON.stringify(location, Object.keys(location).sort())).digest("hex")
  .slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5") : null

// stdout is exclusively a framed response channel to the native host.
console.log = console.info = console.warn = console.error = () => undefined

function start(master: Buffer) {
  if (master.length !== 32) throw new Error("Service key unavailable")
  const state = new SecureStore("state.bin", {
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
  const db = new DatabaseSync("managed.sqlite")
  db.exec("PRAGMA auto_vacuum=FULL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS operations (actor TEXT, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP)")
  const previous = JSON.parse(state.get("connection") ?? "null")
  if (previous && (previous.storage?.kind === "local" ? local : previous.storage?.storageAccountName) !== account) state.delete("connection")
  const keys = new BackupKeys(state)
  const store = new LocalBlobStore(join(process.cwd(), "Backups"), keys.keyring())
  const queue = new CopyQueue(db)
  db.exec("DELETE FROM segments WHERE NOT EXISTS (SELECT 1 FROM copies WHERE name=batch AND payload IS NOT NULL)")
  // Reinstallation may replace the configured location. Old work stays bound to its destination.
  const copyStatus = () => {
    const current = destinationId ? queue.status(destinationId, tenant) : { pending: 0, failed: 0 }
    for (const id of queue.pendingDestinations(tenant)) {
      if (id === destinationId) continue
      const old = queue.status(id, tenant)
      current.failed += old.pending
      current.pending += old.pending
    }
    return current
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
  const reader = new BackupReaderService(state, { services: () => policies.read(tenant)?.policy.selection ?? DEFAULT_SELECTION })
  // Never replay an ambiguous commit. Retire only that slot and allow later occurrences.
  if (db.prepare("UPDATE schedule_claims SET token=NULL,next_try=NULL WHERE token IS NOT NULL").run().changes) {
    state.set("interrupted", new Date().toISOString())
  }
  let interrupted = !!state.get("interrupted")
  let running = false
  let transfer: Promise<void> | undefined
  const shutdown = new AbortController()
  let controller = new AbortController()
  const tick = async () => {
    if (running || !proof()) return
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
        reader: id => {
          const status = reader.status(id)
          const tokens = status && reader.tokens({ tenantId: id, clientId: status.clientId, trigger: "scheduled", storageAccountName: account })
          if (!tokens || tokens.mode !== "app-only" || !tokens.registrationId) throw new Error("Verify Backup Reader")
          return { ...tokens, mode: "app-only", registrationId: tokens.registrationId }
        },
        fetch: async (input, init) => {
          const request = new Request(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, shutdown.signal]) : shutdown.signal })
          const url = new URL(request.url)
          if (localAccountFromUrl(url) === local && account === local) return handleLocalBlobRequest(store, request)
          if (url.protocol !== "https:" || !(url.hostname === "graph.microsoft.com" || (account !== local && url.hostname === account + ".blob.core.windows.net"))) throw new Error("Unexpected service endpoint")
          return fetch(request, { redirect: "error" })
        },
        destination: (_, id) => {
          if (!location || id !== destinationId) throw new Error("Review deployment")
          const target = location.kind === "folder" ? folderTarget(id, location.root) : s3Target({ ...location, id }, undefined, signal)
          return { target, key: keys.keyring()[0]! }
        },
      }, tenant, new Date(now))
      if (result.job) state.set("last", JSON.stringify({ time: new Date().toISOString(), status: result.job.status,
        backup: result.job.backupFolder, staging: result.staging }))
    } catch {
      state.set("last", JSON.stringify({ time: new Date().toISOString(), status: "Check service identity, storage and license" }))
    } finally { running = false }
  }
  const timer = setInterval(() => void tick().catch(() => undefined), 60_000)
  timer.unref()
  void tick().catch(() => undefined)
  const stop = async () => {
    clearInterval(timer)
    shutdown.abort()
    while (running) await new Promise(resolve => setTimeout(resolve, 100))
    await transfer
  }
  const dispatch = async (actor: string, input: { token?: string; request: ManagedAction }) => {
    if (!/^S-1-[0-9-]+$/.test(actor)) throw new Error("Missing caller")
    const { request, token } = input
    if (token && proof(token) && token !== state.get("entitlement")) state.set("entitlement", token)
    const operator = access(actor)
    const action = request.action
    if (action !== "read" && action !== "discard" && !proof(token)) throw new Error("Activate Pro or MSP on this tenant first.")
    if (action !== "read") db.prepare("INSERT INTO operations(actor,action) VALUES(?,?)").run(actor, action)
    let file: string | undefined
    if (action === "certificate") {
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
    } else if (action === "retryCopies") {
      if (!destinationId || transfer || running) throw new Error("Wait for the current transfer.")
      queue.retry(destinationId, tenant)
      void tick().catch(() => undefined)
    } else if (action === "discard") {
      const current = operator.read(tenant)
      if (!running && transfer && current?.revision === request.expected && request.pending === copyStatus().pending) {
        controller.abort()
        await transfer
      }
      if (!current || current.revision !== request.expected || running || transfer ||
          request.pending !== copyStatus().pending) throw new Error("Policy changed. Reload before discarding.")
      db.exec("BEGIN IMMEDIATE")
      try {
        operator.save(tenant, current.revision, { ...current.policy, secondaryId: null })
        for (const id of queue.pendingDestinations(tenant)) queue.abandon(id, tenant, false)
        db.exec("COMMIT")
      } catch (error) { db.exec("ROLLBACK"); throw error }
    } else if (action === "save") {
      if (running) throw new Error("Policy changed. Reload after the run finishes.")
      if (queue.pendingDestinations(tenant).some(id => id !== request.policy.secondaryId)) throw new Error("Destination unavailable. Finish or discard pending transfers first.")
      if (request.policy.schedule.enabled && reader.status(tenant)?.state !== "verified") throw new Error("Verify the service certificate first.")
      if (request.policy.schedule.enabled && (local === account || request.policy.secondaryId) && !state.get("savedKey")) throw new Error("Save the service recovery key first.")
      if (location && destinationId && request.policy.secondaryId === destinationId && operator.read(tenant)?.policy.secondaryId !== destinationId) {
        try {
          const target = location.kind === "folder" ? folderTarget(destinationId, location.root) : s3Target({ ...location, id: destinationId }, undefined, AbortSignal.timeout(45_000))
          try { await checkDestination(target) } finally { target.close?.() }
        } catch { throw new Error("Destination unavailable. Check access for the Windows service identity.") }
        if (running) throw new Error("Policy changed. Reload after the run finishes.")
      }
      operator.save(tenant, request.expected, request.policy)
      // Publish only the configured desktop registration. The service reader is a separate identity.
      const connection = request.connection
      if (connection && isGuid(connection.clientId) && !state.get("connection")) {
        const storage = connection.storage
        const azure = storage?.kind === "azure" && storage.storageAccountName === account && isGuid(storage.subscriptionId) && typeof storage.resourceGroupName === "string"
          ? { kind: "azure", storageAccountName: account, subscriptionId: storage.subscriptionId, resourceGroupName: storage.resourceGroupName, location: String(storage.location ?? "").slice(0, 64) }
          : undefined
        state.set("connection", JSON.stringify({ clientId: connection.clientId, name: String(connection.name).slice(0, 128),
          storage: account === local ? { kind: "local" } : azure }))
      }
    } else if (action !== "read") throw new Error("Unknown request")
    const current = operator.read(tenant), identity = reader.status(tenant), license = proof()
    const copies = copyStatus()
    const status: ManagedStatus = {
      account, connection: JSON.parse(state.get("connection") ?? "null") ?? undefined, revision: current?.revision ?? 0, policy: current?.policy, actor: current?.actor,
      reader: identity ? { state: identity.state, clientId: identity.clientId, notAfter: identity.notAfter, renewal: identity.renewalPending } : undefined,
      savedKey: !!state.get("savedKey"), secondaryId: destinationId,
      destination: location?.kind === "folder" ? location.root : location ? "s3://" + location.bucket + "/" + location.prefix : undefined,
      stagingPending: !!destinationId && queue.waiting(tenant, undefined, destinationId),
      transferring: !!transfer, copies, pending: copies.pending,
      last: JSON.parse(state.get("last") ?? "null") ?? undefined, interrupted, running,
      expires: license ? new Date(license.exp * 1000).toISOString() : undefined,
    }
    return { status, file }
  }
  return { dispatch, stop }
}

async function serve() {
  let dispatch: ReturnType<typeof start> | undefined
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!dispatch) {
      if (!line.startsWith("TVS1 ")) throw new Error("Unsupported service protocol")
      dispatch = start(Buffer.from(line.slice(5), "base64"))
      process.stdout.write("TVS1 READY\n")
      continue
    }
    const [sequence, actor, body] = line.split(" ")
    if (!sequence || !/^\d+$/.test(sequence)) throw new Error("Missing request ID")
    try {
      const data = await dispatch.dispatch(actor!, JSON.parse(Buffer.from(body!, "base64").toString("utf8")))
      process.stdout.write(sequence + " " + JSON.stringify(data) + "\n")
    } catch (error) {
      const detail = error instanceof BackupReaderError ? error.message.slice(0, 2048) : error instanceof Error && /^(Activate Pro|Policy changed|Verify the service|Save the service|Check tenant|Invalid retention|Destination unavailable)/.test(error.message)
        ? error.message : "The service could not complete this operation. Check the tenant, certificate and permissions."
      process.stdout.write(sequence + " " + JSON.stringify({ error: detail }) + "\n")
    }
  }
  await dispatch?.stop()
  process.exit(0)
}
void serve().catch(() => process.exit(1))
