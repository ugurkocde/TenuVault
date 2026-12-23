import { installers, WIN32 } from "../../shared/app-sources/installers"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { beginRestoreAudit, recordRestorePreparationFailure } from "../../portal/lib/audit/restore"
import type { AppRestoreProgress, AppRestoreResult, CapturedAppSource } from "../../shared/app-sources/types"
import type { AuditJobItem } from "~/lib/audit/types"
import type { AppSourceStore } from "../app-sources/store"
import type { ContentEncryption } from "./content-stream"
import { encryptRestoreContent, newRestoreSecrets, type RestoreSecrets } from "./restore-encryption"
import { graphContinuation } from "../../shared/graph-continuation"
import { FetchPreconditionError } from "../api/network-error"
import { AppRestoreRejected, putRestoreBlock, restoreGraph, type RestoreGraph } from "./restore-graph"
import { assertRestoredSettings, restoreBody, snapshotHash, validateSnapshot, type AppRestoreSnapshot } from "./restore-snapshot"

const BASE = "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps"
const GUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const identifier = (v: unknown) => { if (typeof v !== "string" || !GUID.test(v)) throw new Error("Intune returned an invalid app or file identifier."); return v }
const versionId = (v: unknown) => { if (typeof v !== "string" || !/^\d{1,12}$/.test(v)) throw new Error("Intune returned an invalid content version."); return v }
interface RestoreRecord {
  schema: 1; id: string; sourceId: string; target: string; name: string; settingsHash: string
  secrets: RestoreSecrets; creationStarted: boolean; appId?: string; version?: string; fileId?: string; completed?: boolean
}
export interface RestoreOptions {
  graph: RestoreGraph; fetch: typeof fetch; signal: AbortSignal
  progress: (value: AppRestoreProgress) => void
  authorizeUpload?: () => Promise<void>
  confirmMissingCreation?: (marker: string) => Promise<boolean>
  audit?: (value: AppRestoreAuditObservation) => void
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
}
export interface AppRestoreAuditObservation {
  operationId: string
  appId?: string
  creationApplied?: boolean
  creationRejected?: boolean
  metadataVerified?: boolean
  publicationApplied?: boolean
  publicationVerified?: boolean
  unchanged?: boolean
  dispatched?: boolean
  wrote?: boolean
}

export async function restoreAppWithAudit(store: AppSourceStore, source: CapturedAppSource, snapshot: AppRestoreSnapshot, target: string, name: string, options: {
  confirmMissingCreation?: RestoreOptions["confirmMissingCreation"]
  getGraphToken: () => Promise<string>; authorizeDispatch?: () => Promise<void>; authorizeUpload: () => Promise<void>; fetch: typeof fetch; signal: AbortSignal; progress: RestoreOptions["progress"]; operationId: string
}): Promise<AppRestoreResult> {
  const { getGraphToken, fetch, signal, progress, operationId } = options
  const preparation = { destination: target, sourceTenantId: source.receipt.tenantId, sourceBackupId: source.id, operationId,
    runId: randomUUID(), action: "Restore app backup" }
  const original: AuditJobItem = { folder: "Apps", sourceId: source.receipt.appId, outcome: "unattempted",
    planned: [{ operation: "create", field: "metadata" }, { operation: "publish", field: "content" }] }
  let audit: ReturnType<typeof beginRestoreAudit>
  let observed: AppRestoreAuditObservation | undefined
  let authenticated = false
  const graph = restoreGraph(async () => {
    if (authenticated) return getGraphToken()
    // Use the existing first Graph read for sign-in, after local restore validation.
    const graphToken = await getGraphToken()
    authenticated = true
    audit = beginRestoreAudit({ ...preparation, operationId: observed?.operationId ?? operationId, graphToken, items: [original] })
    audit?.started(0)
    return graphToken
  }, fetch, signal, options.authorizeDispatch)
  try {
    return await restoreCapturedApp(store, source, snapshot, target, name, {
      graph, fetch, signal, progress, authorizeUpload: options.authorizeUpload, confirmMissingCreation: options.confirmMissingCreation,
      audit: state => {
        if (observed?.operationId !== state.operationId) audit?.correlate(state.operationId)
        observed = state
        audit?.item(0, appRestoreAuditItem(original, state))
      },
    })
  } catch (error) {
    if (audit) {
      audit.item(0, appRestoreAuditItem(original, observed, true))
    } else {
      void recordRestorePreparationFailure({ ...preparation, operationId: observed?.operationId ?? operationId }, signal.aborted)
        .catch(() => console.warn("[audit] Restore preparation failure could not be recorded"))
    }
    throw error
  } finally { audit?.finish() }
}

export function appRestoreAuditItem(original: AuditJobItem, state: AppRestoreAuditObservation | undefined, failed = false): AuditJobItem {
  return {
    ...original, targetId: state?.appId,
    outcome: failed ? state?.wrote ? "partial" : state?.dispatched && !state.creationRejected ? "uncertain" : "failed"
      : state?.publicationVerified ? state.unchanged ? "unchanged" : "created"
        : state?.wrote ? "partial" : "uncertain",
    reason: failed ? "APP_RESTORE_FAILED" : undefined,
    applied: [
      ...(state?.creationApplied ? [{ operation: "create", field: "metadata" } as const] : []),
      ...(state?.publicationApplied ? [{ operation: "publish", field: "content" } as const] : []),
    ],
    verified: [
      ...(state?.metadataVerified ? [{ operation: "create", field: "metadata" } as const] : []),
      ...(state?.publicationVerified ? [{ operation: "publish", field: "content" } as const] : []),
    ],
  }
}

const pause = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal })
async function all(graph: RestoreGraph, initial: string): Promise<Record<string, unknown>[]> {
  const values: Record<string, unknown>[] = []; let next: string | null = initial, count = 0, bytes = 0
  const seen = new Set([initial])
  while (next) {
    if (++count > 500) throw new Error("The destination list is too large to reconcile safely.")
    const page = await graph("GET", next)
    if (!Array.isArray(page.value) || page.value.some(v => !v || typeof v !== "object" || Array.isArray(v))) throw new Error("Intune returned an invalid destination list.")
    bytes += Buffer.byteLength(JSON.stringify(page.value))
    if (bytes > 32 * 1024 ** 2 || values.length + page.value.length > 10000) throw new Error("The destination list exceeds the reconciliation limit.")
    values.push(...page.value)
    const link = page["@odata.nextLink"]
    if (link !== undefined && (typeof link !== "string" || !link.trim())) throw new Error("Invalid destination list continuation.")
    next = link === undefined ? null : graphContinuation(initial, link, seen)
  }
  return values
}

/** One durable restore per captured version and destination. Retries never silently create another app. */
export async function restoreCapturedApp(store: AppSourceStore, source: CapturedAppSource, snapshot: AppRestoreSnapshot, target: string, name: string, options: RestoreOptions): Promise<AppRestoreResult> {
  return store.withRestoreLock(source.tenantId, source.id, target, options.signal, () => restoreOwnedApp(store, source, snapshot, target, name, options))
}

async function restoreOwnedApp(store: AppSourceStore, source: CapturedAppSource, snapshot: AppRestoreSnapshot, target: string, name: string, options: RestoreOptions): Promise<AppRestoreResult> {
  const { graph, fetch: fetchImpl, signal, progress } = options, wait = options.wait ?? pause
  const type = source.receipt.appType
  validateSnapshot(snapshot, source.receipt)
  const body = restoreBody(snapshot, name), settingsHash = snapshotHash(snapshot)
  if (installers[type].format !== source.format || (source.configurationSha256 && source.configurationSha256 !== settingsHash) ||
      (type !== WIN32 && snapshot.macFile?.size !== source.bytes)) throw new Error("The installer does not match the reviewed backup.")
  const totalBytes = 48 + (Math.floor(source.bytes / 16) + 1) * 16
  const report = (phase: AppRestoreProgress["phase"], uploadedBytes = 0) => progress({ phase, uploadedBytes, totalBytes })
  signal.throwIfAborted()
  report("verifying")
  await graph("GET", `${BASE}?$select=id&$top=1`)
  let record = await store.readRestoreRecord<RestoreRecord>(source.tenantId, source.id, target)
  if (record) {
    if (record.schema !== 1 || !GUID.test(record.id) || record.sourceId !== source.id || record.target !== target || record.settingsHash !== settingsHash || record.name !== name.trim()) throw new Error("An earlier restore exists for this backup and destination with different settings. Use its original app name to reconcile it.")
    if (record.appId) identifier(record.appId)
    if (record.version) versionId(record.version)
    if (record.fileId) identifier(record.fileId)
  } else {
    record = { schema: 1, id: randomUUID(), sourceId: source.id, target, name: name.trim(), settingsHash, secrets: newRestoreSecrets(), creationStarted: false }
  }
  const observed: AppRestoreAuditObservation = { operationId: record.id }
  const audit = (evidence: Partial<AppRestoreAuditObservation> = {}) => {
    Object.assign(observed, { appId: record.appId }, evidence)
    options.audit?.({ ...observed })
  }
  const write = async <T>(run: () => Promise<T>, evidence: Partial<AppRestoreAuditObservation> = {}): Promise<T> => {
    if (!observed.dispatched) audit({ dispatched: true })
    const value = await run()
    if (!observed.wrote || Object.keys(evidence).length) audit({ wrote: true, ...evidence })
    return value
  }
  audit()
  const save = () => store.writeRestoreRecord(source.tenantId, source.id, target, record)
  const marker = `[TenuVault restore ${record.id}]`
  body.notes = [typeof body.notes === "string" ? body.notes : "", marker].filter(Boolean).join("\n")
  const result = (): AppRestoreResult => ({ appId: record!.appId!, tenantId: target, name: record!.name, contentVersion: record!.version!, sourceId: source.id })
  // Validate the complete source before creating anything. No plaintext reaches disk.
  const encryption: { profile?: ContentEncryption } = {}
  for await (const _part of encryptRestoreContent(store.content(source.tenantId, source.id, signal), record.secrets, source, encryption)) { signal.throwIfAborted() }
  await save()
  if (!record.appId && record.creationStarted) {
    const findCreation = async () => {
      const apps = await all(graph, `${BASE}?$select=id,notes&$top=100`)
      const matches = apps.filter(app => typeof app.notes === "string" && app.notes.split(/\r?\n/).includes(marker))
      if (matches.length > 1 || (!matches.length && apps.some(app => typeof app.id !== "string" || !GUID.test(app.id) || (app.notes !== null && typeof app.notes !== "string")))) {
        throw new Error("The earlier app creation could not be verified. Review the destination apps in Intune.")
      }
      return matches[0]
    }
    let found = await findCreation()
    if (!found) {
      // Older records do not distinguish a refused create from a lost reply. An
      // empty search alone never authorizes another POST. Recheck after review.
      signal.throwIfAborted()
      if (!await options.confirmMissingCreation?.(marker)) throw new Error("The earlier app creation could not be confirmed. Check Intune before retrying. TenuVault will not create a duplicate automatically.")
      signal.throwIfAborted()
      found = await findCreation()
    }
    if (found) {
      record.appId = identifier(found.id)
      await save()
      audit()
    }
  }
  if (!record.appId) {
    report("creating"); record.creationStarted = true; await save()
    if (signal.aborted) {
      // No request has been dispatched. Persist that fact so a deliberate retry
      // can create the app; unknown POST outcomes still require reconciliation.
      record.creationStarted = false; await save(); signal.throwIfAborted()
    }
    try {
      record.appId = identifier((await write(() => graph("POST", BASE, body), { creationApplied: true })).id)
    } catch (error) {
      if (error instanceof FetchPreconditionError || error instanceof AppRestoreRejected) {
        record.creationStarted = false
        audit(error instanceof AppRestoreRejected ? { creationRejected: true } : { dispatched: false })
        await save()
        signal.throwIfAborted()
      }
      throw error
    }
    audit()
    await save()
  }
  const appUrl = `${BASE}/${record.appId}`, contentUrl = `${appUrl}/${type.slice(1)}/contentVersions`
  const existing = await graph("GET", appUrl)
  if (existing["@odata.type"] !== type || typeof existing.notes !== "string" || !existing.notes.split("\n").includes(marker)) throw new Error("The destination app no longer belongs to this restore. No changes were made to it.")
  assertRestoredSettings(body, existing)
  audit({ metadataVerified: true })
  if (record.completed) {
    if (existing.committedContentVersion !== record.version || existing.publishingState !== "published") throw new Error("The previously restored destination app has changed. Review it in Intune.")
    audit({ publicationVerified: true, unchanged: true })
    report("completed", totalBytes); return result()
  }
  if ((await all(graph, `${appUrl}/assignments`)).length) throw new Error("This destination app was assigned while the restore was incomplete. Remove its assignments in Intune before continuing.")
  if (!record.version) {
    const versions = await all(graph, contentUrl)
    if (versions.length > 1) throw new Error("The destination has unexpected content versions. Review it in Intune.")
    record.version = versionId(versions[0]?.id ?? (await write(() => graph("POST", contentUrl, {}))).id); await save()
  }
  const filesUrl = `${contentUrl}/${record.version}/files`
  if (!record.fileId) {
    const files = await all(graph, filesUrl)
    if (files.length > 1) throw new Error("The destination has unexpected content files. Review it in Intune.")
    record.fileId = identifier(files[0]?.id ?? (await write(() => graph("POST", filesUrl, { "@odata.type": "#microsoft.graph.mobileAppContentFile", name: type === WIN32 ? `${record.id}.intunewin` : body.fileName, size: source.bytes, sizeEncrypted: totalBytes, manifest: null, isDependency: false }))).id); await save()
  }
  const fileUrl = `${filesUrl}/${record.fileId}`
  const poll = async (states: string[]) => {
    for (let attempt = 0; attempt < 180; attempt++) {
      signal.throwIfAborted()
      const file = await graph("GET", fileUrl)
      if (states.includes(String(file.uploadState))) return file
      if (/Failed|TimedOut/i.test(String(file.uploadState))) throw new Error("Intune could not process the installer. Retry this restore and check its destination app.")
      await wait(2000, signal)
    }
    throw new Error("Intune is still processing the installer. Retry this restore to check the same destination app.")
  }
  let file = await graph("GET", fileUrl)
  if (type !== WIN32 && (file.name !== body.fileName || file.size !== source.bytes || file.sizeEncrypted !== totalBytes)) {
    throw new Error("The destination content file does not match the reviewed macOS installer.")
  }
  if (/^azureStorageUri(?:Request|Renewal)(?:Failed|TimedOut)$/.test(String(file.uploadState))) {
    // Intune refuses renewal after a terminal storage failure and its Win32 file
    // DELETE route is unavailable. Keep the journal and draft; never duplicate it.
    throw new Error("Intune cannot resume this failed upload. The unassigned draft has been retained for review in Intune. No replacement app was created.")
  }
  if (file.uploadState === "commitFilePending") file = await poll(["commitFileSuccess"])
  if (file.uploadState !== "commitFileSuccess") {
    const ready = ["azureStorageUriRequestSuccess", "azureStorageUriRenewalSuccess"]
    // Fresh files can briefly report "success" before allocation starts. Renewal
    // is not valid until Intune has actually issued an upload URI.
    if (!ready.includes(String(file.uploadState))) file = await poll(ready)
    const expiry = Date.parse(String(file.azureStorageUriExpirationDateTime))
    if (Number.isFinite(expiry) && expiry <= Date.now() + 60000) {
      await write(() => graph("POST", `${fileUrl}/renewUpload`))
      file = await poll(["azureStorageUriRenewalSuccess"])
    }
    let sas = String(file.azureStorageUri ?? ""), renewed = Date.now()
    const ids: string[] = [], block = Buffer.alloc(4 * 1024 ** 2)
    let used = 0, uploaded = 0
    const upload = async () => {
      signal.throwIfAborted()
      if (Date.now() - renewed > 6 * 60_000) {
        await write(() => graph("POST", `${fileUrl}/renewUpload`)); const renewedFile = await poll(["azureStorageUriRenewalSuccess"])
        sas = String(renewedFile.azureStorageUri ?? ""); renewed = Date.now()
      }
      const id = Buffer.from(String(ids.length).padStart(6, "0")).toString("base64")
      await write(() => putRestoreBlock(sas, { comp: "block", blockid: id }, block.subarray(0, used), fetchImpl, signal, options.authorizeUpload))
      ids.push(id); uploaded += used; used = 0; report("uploading", uploaded)
    }
    report("uploading")
    const second: { profile?: ContentEncryption } = {}
    for await (const bytes of encryptRestoreContent(store.content(source.tenantId, source.id, signal), record.secrets, source, second, encryption.profile)) {
      for (let offset = 0; offset < bytes.length;) {
        const n = Math.min(block.length - used, bytes.length - offset)
        bytes.copy(block, used, offset, offset + n); used += n; offset += n
        if (used === block.length) await upload()
      }
    }
    if (used) await upload()
    if (uploaded !== totalBytes || !second.profile) throw new Error("The uploaded installer length is invalid.")
    signal.throwIfAborted()
    await write(() => putRestoreBlock(sas, { comp: "blocklist" }, `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map(id => `<Latest>${id}</Latest>`).join("")}</BlockList>`, fetchImpl, signal, options.authorizeUpload))
    report("committing", totalBytes)
    await write(() => graph("POST", `${fileUrl}/commit`, { fileEncryptionInfo: second.profile }))
    file = await poll(["commitFileSuccess"])
  }
  if (file.isCommitted !== true || Number(file.size) !== source.bytes || Number(file.sizeEncrypted) !== totalBytes) throw new Error("Intune did not confirm the complete installer content.")
  report("publishing", totalBytes)
  await write(() => graph("PATCH", appUrl, { "@odata.type": type, committedContentVersion: record.version }), { publicationApplied: true })
  for (let attempt = 0; attempt < 90; attempt++) {
    const app = await graph("GET", appUrl)
    if (app.committedContentVersion === record.version && app.publishingState === "published") {
      assertRestoredSettings(body, app)
      if ((await all(graph, `${appUrl}/assignments`)).length) throw new Error("The app was published, but assignments were added outside this restore. Review them in Intune.")
      audit({ publicationVerified: true })
      record.completed = true; await save(); report("completed", totalBytes); return result()
    }
    await wait(2000, signal)
  }
  throw new Error("Intune has not finished publishing the app. Retry to verify this same restore.")
}
