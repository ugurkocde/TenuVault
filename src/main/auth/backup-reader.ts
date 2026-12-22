import { ConfidentialClientApplication, LogLevel } from "@azure/msal-node"
import type { BackupRequest, RunTokens } from "../backup/engine"
import type { BackupReaderStatus, BackupReaderTestResult } from "../../shared/ipc"
import type { SecureStore } from "../storage/secure-store"
import { RESOURCE_SCOPES } from "../../shared/constants"
import { accessTokenClaims } from "./token-identity"
import { isGuid, normalizeGuid } from "../../shared/security"
import { DEFAULT_SELECTION, MODULES, type ServiceSelection } from "../../shared/services/modules"
import { READER_ALLOWED_ROLES, readerExcludedFolders, readerRequiredRoles, SCRIPT_SERVICE } from "../../shared/services/manifest"
import { namedSignInCode, signInLogCode, signInErrorRow } from "../../shared/sign-in-errors"
import { certificateIdentity, createSelfSignedCertificate, type GeneratedCertificate } from "./certificate"
import { fetchNetworkClient } from "./network-client"
import { certificateAssertion, type AssertionPadding } from "./client-assertion"
import { ManagedIdentityUnavailable, type AcquireManagedIdentity } from "./managed-identity"
import type { ReaderCredentialKind, WindowsCertificate, WindowsCertificateStore } from "../../shared/app-sign-in"

/**
 * The Backup Reader: an optional, read-only app-only identity a tenant can add so scheduled backups
 * keep running when Conditional Access session controls (such as sign-in frequency) end the admin's
 * session. Scheduled backups use it, and with app sign-in turned on (see app-sign-in.ts) every other
 * read does too. A restore or any other change always uses the admin's own sign-in.
 *
 * It proves itself in one of three ways: a certificate TenuVault created, whose private key never
 * leaves this device's encrypted store; a certificate of the Windows certificate store, whose key
 * Windows or the TPM keeps; or the managed identity of an Azure VM or Azure Arc server.
 */

/*
 * The Microsoft Graph application permissions of a Backup Reader come from the permission manifest
 * (shared/services/manifest) and follow the services the tenant backs up. It may hold the read
 * permission of any area of any service, and nothing else. It must hold every permission of a
 * service that is on and reads without a token pre-check, which is Intune. A permission it lacks
 * for any other service that is on only leaves that service's types out.
 */

const CERTIFICATE_DAYS = 365

/** The resource identifiers a managed identity endpoint takes, instead of scopes. */
const RESOURCES = { graph: "https://graph.microsoft.com", storage: "https://storage.azure.com" }

const AUDIENCES = {
  graph: new Set(["https://graph.microsoft.com", "https://graph.microsoft.com/", "00000003-0000-0000-c000-000000000000"]),
  storage: new Set(["https://storage.azure.com", "https://storage.azure.com/", "e406a681-f3d4-42a8-90b6-c2b029497af1"]),
}

/**
 * The Backup Reader cannot be used: it is not set up, its certificate or permissions changed, or
 * Microsoft refused it. Signing in again cannot fix it, so it is never a SignInRequiredError.
 */
export class BackupReaderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "BackupReaderError"
  }
}

/** A certificate of the Windows certificate store. Windows signs with its key; TenuVault never has it. */
interface StoreCertificate {
  kind: "windowsStore"
  store: WindowsCertificateStore
  certificatePem: string
  /** SHA-1, which Windows finds the certificate by. */
  thumbprint: string
  thumbprintSha256: string
  notBefore: string
  notAfter: string
  hardware: boolean
}

/** This computer's managed identity. Azure keeps and renews its credential. */
interface ManagedIdentity {
  kind: "managedIdentity"
  /** Set for a user-assigned identity; without it, the computer's own. */
  userAssignedClientId?: string
  /** The identity's object ID, which its permissions are assigned to. */
  principalId: string
  certificatePem: ""
  /** Names the identity where a certificate is named by its thumbprint. */
  thumbprintSha256: string
  notBefore: string
  notAfter: string
}

export type ReaderKey = (GeneratedCertificate & { kind?: undefined }) | StoreCertificate | ManagedIdentity

const kindOf = (key: ReaderKey): ReaderCredentialKind => key.kind ?? "generated"

/** A managed identity has no expiry of its own. */
const NEVER = "9999-12-31T00:00:00.000Z"

export interface BackupReaderCredential {
  tenantId: string
  /** The Backup Reader app registration's application (client) ID; empty until linked. */
  clientId: string
  /** The certificate Microsoft accepted at the last verification; null before the first one. */
  active: ReaderKey | null
  /** A new certificate waiting to be uploaded and verified, for setup or renewal. */
  pending: ReaderKey | null
  /** The exact Graph roles seen at the last verification. Scheduled backups use no role beyond them. */
  verifiedRoles: string[] | null
  verifiedAt?: string
  /** How the roles of the last token differed from the verified ones, until they match or are verified again. */
  roleChange?: { added: string[]; removed: string[]; at: string }
  /** The certificate file last saved from the card, tied to its certificate so a new one hides it. */
  exportedCertificate?: { fileName: string; at: string; thumbprintSha256: string }
  lastTest?: BackupReaderTestResult
  /** The last scheduled backup that ran app-only, whatever its outcome. */
  lastRun?: { at: string; status: string }
}

export interface AcquiredToken {
  accessToken: string
  expiresOn?: Date | null
}

/**
 * Requests an app-only token for `scope` with the certificate; replaced in tests. `fresh` skips the
 * token cache, so a verification sees permission changes made since the last token.
 */
export type AcquireToken = (credential: { tenantId: string; clientId: string; certificate: ReaderKey }, scope: string, options?: { fresh?: boolean }) => Promise<AcquiredToken>

const KEY = "backupReader."
/**
 * Readers whose credential is not a certificate TenuVault created. Versions before app sign-in
 * would set such a record aside as unreadable, so it has its own key and they see no reader.
 */
const EXTERNAL_KEY = "appReader."

/** What the credentials outside this process need; left out where they are not available. */
export interface ReaderCredentialSources {
  /** Signs with a certificate of the Windows certificate store. */
  sign?: (certificate: { store: WindowsCertificateStore; thumbprint: string }, data: Buffer, padding: AssertionPadding) => Promise<Buffer>
  managedIdentity?: AcquireManagedIdentity
}

export class BackupReaderService {
  private readonly bindToken?: (tenantId: string, clientId: string, scope: string, token: string, expiresOn?: Date | null) => void
  private readonly connectionChanged?: (tenantId: string) => void
  private readonly now: () => Date
  private readonly acquire: AcquireToken
  private readonly sources: ReaderCredentialSources
  private readonly services: (tenantId: string) => ServiceSelection

  constructor(
    private readonly store: SecureStore,
    // fetch: the bridged Chromium fetch MSAL token traffic must use, like AuthManager. Token
    // requests through the bridge are also license-checked there, so this must stay the bridge.
    // services: what the tenant backs up, which decides the roles its reader needs. When left out,
    // the services that are on by default.
    options: { now?: () => Date; acquire?: AcquireToken; fetch?: typeof fetch; services?: (tenantId: string) => ServiceSelection; connectionChanged?: (tenantId: string) => void; bindToken?: BackupReaderService["bindToken"]; sources?: ReaderCredentialSources } = {},
  ) {
    this.bindToken = options.bindToken
    this.connectionChanged = options.connectionChanged
    this.now = options.now ?? (() => new Date())
    this.sources = options.sources ?? {}
    this.acquire = options.acquire ?? msalAcquire(options.fetch, this.sources)
    this.services = options.services ?? (() => DEFAULT_SELECTION)
  }

  /** The credential used for requests, never the public certificate waiting beside an active one. */
  connectionIdentity(tenantId: string): string | null {
    const credential = this.read(tenantId)
    return (credential?.active ?? credential?.pending)?.thumbprintSha256 ?? null
  }

  status(tenantId: string): BackupReaderStatus | null {
    const credential = this.read(tenantId)
    if (!credential) return null
    const shown = credential.pending ?? credential.active!
    const identity = certificateIdentity(shown.certificatePem)
    const exported = credential.exportedCertificate
    return {
      tenantId: credential.tenantId,
      clientId: credential.clientId,
      state: credential.active && credential.verifiedRoles ? "verified" : "pending",
      credential: kindOf(shown),
      ...(shown.kind === "windowsStore" ? { store: shown.store, hardware: shown.hardware } : {}),
      ...(shown.kind === "managedIdentity" ? { principalId: shown.principalId, userAssigned: !!shown.userAssignedClientId } : {}),
      certificatePem: shown.certificatePem,
      thumbprintSha256: shown.thumbprintSha256,
      thumbprint: identity.thumbprint,
      certificateName: identity.name,
      notAfter: (credential.active ?? shown).notAfter,
      verifiedRoles: credential.verifiedRoles,
      verifiedAt: credential.verifiedAt ?? null,
      exportedCertificate: exported && exported.thumbprintSha256 === shown.thumbprintSha256 ? { fileName: exported.fileName, at: exported.at } : null,
      lastTest: credential.lastTest ?? null,
      lastRun: credential.lastRun ?? null,
      // A verified role the last token no longer carried reads nothing, so its types are named as left out.
      excludedTypes: readerExcludedFolders(credential.verifiedRoles && credential.verifiedRoles.filter((role) => !credential.roleChange?.removed.includes(role)), this.services(credential.tenantId)),
      roleChange: credential.roleChange ?? null,
      renewalPending: !!credential.active && !!credential.pending,
    }
  }

  /**
   * Creates a certificate to upload with the setup script: the first one, or a renewal kept next to
   * the active certificate until it is verified. A certificate already waiting is kept, so running
   * the script with the exported file and then verifying always matches.
   */
  prepare(tenantId: string, deviceName: string): BackupReaderStatus {
    const tenant = normalizeGuid(tenantId)
    const credential = this.read(tenant) ?? newCredential(tenant)
    this.requireSameIdentity(credential, "generated")
    // One waiting certificate at a time: choosing a new one replaces a Windows certificate that was not verified.
    if (!credential.pending || kindOf(credential.pending) !== "generated") {
      const subject = `TenuVault Backup Reader (${deviceName.replace(/[^\w .-]/g, "").slice(0, 48) || "device"})`
      credential.pending = createSelfSignedCertificate(subject, CERTIFICATE_DAYS, this.now())
      delete credential.exportedCertificate
    }
    this.write(credential)
    return this.status(tenant)!
  }

  /** Uses a certificate of the Windows certificate store, for setup or as the renewal of the one in use. */
  prepareWindowsCertificate(tenantId: string, certificate: WindowsCertificate): BackupReaderStatus {
    const tenant = normalizeGuid(tenantId)
    const credential = this.read(tenant) ?? newCredential(tenant)
    this.requireSameIdentity(credential, "windowsStore")
    if (credential.active?.thumbprintSha256 === certificate.thumbprintSha256) throw new BackupReaderError("The Backup Reader already uses this certificate. Choose another one.")
    if (credential.pending?.thumbprintSha256 !== certificate.thumbprintSha256) delete credential.exportedCertificate
    const { store, certificatePem, thumbprint, thumbprintSha256, notBefore, notAfter, hardware } = certificate
    credential.pending = { kind: "windowsStore", store, certificatePem, thumbprint, thumbprintSha256, notBefore, notAfter, hardware }
    this.write(credential)
    return this.status(tenant)!
  }

  /**
   * Uses this computer's managed identity. It is identified with an Azure Storage token: Azure
   * keeps a managed identity's tokens for up to a day, so a Microsoft Graph token asked for before
   * its permissions are assigned would make the verification fail long after they are.
   */
  async prepareManagedIdentity(tenantId: string, clientId?: string): Promise<BackupReaderStatus> {
    const tenant = normalizeGuid(tenantId)
    if (clientId && !isGuid(clientId)) throw new BackupReaderError("Enter the client ID of the user-assigned identity, or leave it empty for the computer's own.")
    if (!this.sources.managedIdentity) throw new BackupReaderError("Managed identities are not available on this computer.")
    this.requireSameIdentity(this.read(tenant) ?? newCredential(tenant), "managedIdentity")
    const userAssignedClientId = clientId ? normalizeGuid(clientId) : undefined
    const token = await this.sources.managedIdentity(RESOURCES.storage, { clientId: userAssignedClientId })
    const claims = accessTokenClaims(token.accessToken)
    const appId = claims?.appid ?? claims?.azp
    if (!isGuid(appId) || !isGuid(claims?.oid) || !isGuid(claims?.tid)) throw new BackupReaderError("Azure returned a token that does not name this computer's managed identity.")
    if (normalizeGuid(claims.tid) !== tenant) throw new BackupReaderError("This computer's managed identity belongs to a different tenant. A managed identity can only read the tenant of its Azure subscription.")
    // Read again: the tenant's reader may have changed while Azure answered.
    const credential = this.read(tenant) ?? newCredential(tenant)
    this.requireSameIdentity(credential, "managedIdentity")
    if (credential.active && normalizeGuid(credential.clientId) !== normalizeGuid(appId)) throw new BackupReaderError(DIFFERENT_IDENTITY)
    if (!credential.active) {
      credential.clientId = normalizeGuid(appId)
      credential.pending = {
        kind: "managedIdentity", ...(userAssignedClientId ? { userAssignedClientId } : {}), principalId: normalizeGuid(claims.oid),
        certificatePem: "", thumbprintSha256: `managed-identity:${normalizeGuid(appId)}`, notBefore: this.now().toISOString(), notAfter: NEVER,
      }
      this.write(credential)
    }
    return this.status(tenant)!
  }

  /** A managed identity and an app registration are different identities; one never renews the other. */
  private requireSameIdentity(credential: BackupReaderCredential, kind: ReaderCredentialKind): void {
    if (credential.active && (kindOf(credential.active) === "managedIdentity") !== (kind === "managedIdentity")) throw new BackupReaderError(DIFFERENT_IDENTITY)
    // A waiting managed identity named the client ID; a certificate gets it from the setup script.
    if (!credential.active && credential.pending && kindOf(credential.pending) === "managedIdentity" && kind !== "managedIdentity") credential.clientId = ""
  }

  /**
   * Checks the Backup Reader with Microsoft and records the exact roles it has, so later runs use
   * nothing beyond them. Checks the active certificate, or the waiting one at the first setup or when
   * `renewal` asks for it; a verified renewal replaces the active certificate. Always asks Microsoft for
   * a new token. Throws BackupReaderError with the reason when Microsoft or the checks refuse it.
   */
  async verify(tenantId: string, clientId: string, options: { renewal?: boolean } = {}): Promise<BackupReaderStatus> {
    const credential = this.read(tenantId)
    if (!credential) throw new BackupReaderError("Create the Backup Reader certificate first.")
    if (!isGuid(clientId)) throw new BackupReaderError("Enter the Backup Reader's application (client) ID that the setup script printed.")
    if (credential.active && credential.clientId && normalizeGuid(credential.clientId) !== normalizeGuid(clientId)) {
      throw new BackupReaderError("This tenant already has a Backup Reader with a different application ID. Remove it first to switch.")
    }
    if (options.renewal && !credential.pending) throw new BackupReaderError("No renewal certificate is waiting. Create one with Renew certificate.")
    const certificate = options.renewal || !credential.active ? credential.pending! : credential.active
    const app = { tenantId: credential.tenantId, clientId: normalizeGuid(clientId), certificate }
    const token = await this.acquire(app, RESOURCE_SCOPES.graph, { fresh: true }).catch((error: unknown) => {
      throw refused(error) ?? error
    })
    const selection = this.services(credential.tenantId)
    const roles = verifiedRolesOf(token.accessToken, app, selection)
    requireSomethingToRead(roles, selection)
    credential.clientId = app.clientId
    if (certificate === credential.pending) {
      credential.active = certificate
      credential.pending = null
    }
    credential.verifiedRoles = roles
    credential.verifiedAt = this.now().toISOString()
    delete credential.roleChange
    // A new certificate or new roles make an earlier confidence test meaningless.
    delete credential.lastTest
    this.write(credential)
    return this.status(credential.tenantId)!
  }

  /** Discards a renewal certificate that was not uploaded; the active certificate stays in use. */
  cancelRenewal(tenantId: string): BackupReaderStatus | null {
    const credential = this.read(tenantId)
    if (credential?.active && credential.pending) {
      credential.pending = null
      this.write(credential)
    }
    return this.status(tenantId)
  }

  /** Remembers which public certificate file the admin saved, so the card can name it days later. */
  recordExport(tenantId: string, fileName: string): void {
    const credential = this.read(tenantId)
    const shown = credential?.pending ?? credential?.active
    if (!credential || !shown) return
    credential.exportedCertificate = { fileName, at: this.now().toISOString(), thumbprintSha256: shown.thumbprintSha256 }
    this.write(credential)
  }

  /** Records a confidence test run by the main process (Graph read plus storage check). */
  recordTest(tenantId: string, result: Omit<BackupReaderTestResult, "at">): void {
    const credential = this.read(tenantId)
    if (!credential) return
    credential.lastTest = { ...result, at: this.now().toISOString() }
    this.write(credential)
  }

  /** Records that a scheduled backup actually ran with the reader, for the card and Schedule tab. */
  recordRun(tenantId: string, status: string, trigger: BackupRequest["trigger"], reader: { registrationId?: string; certificate?: string } | undefined): void {
    if (trigger !== "scheduled") return
    try {
      const credential = this.read(tenantId)
      // Only the reader the run captured gets the result; one replaced or renewed while it waited keeps its own card.
      if (!credential || !reader?.registrationId || !reader.certificate || !this.sameReader(credential, reader)) return
      credential.lastRun = { at: this.now().toISOString(), status }
      this.write(credential)
    } catch { console.warn("[backup-reader] Scheduled run status could not be saved") }
  }

  remove(tenantId: string): void {
    this.store.delete(KEY + normalizeGuid(tenantId))
    this.store.delete(EXTERNAL_KEY + normalizeGuid(tenantId))
    this.connectionChanged?.(tenantId)
  }

  /**
   * Tokens for a scheduled backup of the tenant, or null when it has no verified Backup Reader or its
   * certificate has expired, so the backup uses the admin's sign-in as before. Every token is checked
   * before use: right tenant, app and audience, app-only, and no role outside read-only backup.
   *
   * Roles that changed since the verification do not stop the backup. It reads only what the
   * verified roles its token still carries cover: a role added since then is not used, a role
   * removed leaves its types out, and the change is kept for the Backup Reader card to ask for a
   * new verification. A reader that can read nothing the tenant backs up is refused; the backup
   * never moves to the admin's sign-in on its own.
   */
  tokens(request: BackupRequest): RunTokens | null {
    const credential = this.read(request.tenantId)
    if (!credential?.active || !credential.verifiedRoles || !credential.clientId) return null
    if (Date.parse(credential.active.notAfter) <= this.now().getTime()) return null
    const app = { tenantId: credential.tenantId, clientId: credential.clientId, certificate: credential.active }
    const verified = credential.verifiedRoles
    const selection = this.services(credential.tenantId)
    // What the run may read with: the verified roles the reader's token still carries. Microsoft
    // Graph refuses a read whose role was removed from the app, whatever was verified.
    let usable = verified
    // A run asks for a token before every request, so the roles are compared once per set of roles.
    let seen: string | undefined
    const token = async (resource: "graph" | "storage", fresh = false) => {
      const acquired = await (fresh ? this.acquire(app, RESOURCE_SCOPES[resource], { fresh: true }) : this.acquire(app, RESOURCE_SCOPES[resource])).catch((error: unknown) => {
        // A network failure or a transient refusal stays as it is, so the backup is retried.
        throw refused(error, { permanentOnly: true }) ?? error
      })
      if (!acquired.accessToken) throw new BackupReaderError("Microsoft returned no token for the Backup Reader.")
      // The certificate acquisition binds an opaque Storage bearer to this tenant, app and resource.
      // For Graph, verify the current roles on every acquisition, including after an app changes.
      const claims = accessTokenClaims(acquired.accessToken)
      const roles = resource === "storage" && !claims ? [] : checkReaderClaims(claims, app, resource, selection)
      if (resource === "graph" && roles.join(" ") !== seen) {
        this.noteRoleChange(credential.tenantId, roles, { registrationId: credential.clientId, certificate: credential.active?.thumbprintSha256 })
        usable = verified.filter((role) => roles.includes(role))
        requireSomethingToRead(usable, selection)
        // Remembered only once the checks passed, so a refused reader is refused on every request of the run.
        seen = roles.join(" ")
      }
      this.bindToken?.(app.tenantId, app.clientId, RESOURCE_SCOPES[resource], acquired.accessToken, acquired.expiresOn)
      return acquired.accessToken
    }
    return {
      mode: "app-only",
      registrationId: credential.clientId,
      readerCertificate: credential.active.thumbprintSha256,
      graph: (options) => token("graph", options?.fresh),
      storage: () => token("storage"),
      // Answered from the roles in the reader's token, so a run leaves out the types of a role that was removed before it asks for them.
      excludedTypes: async () => {
        await token("graph")
        return readerExcludedFolders(usable, selection)
      },
    }
  }

  /**
   * Keeps how a token's roles differ from the verified ones, and forgets it once they match again.
   * It compares with the roles verified by now, so a backup that started before the admin verified
   * again does not bring the notice back.
   */
  /** The stored reader is still the registration and certificate a run captured. */
  private sameReader(credential: BackupReaderCredential, reader: { registrationId?: string; certificate?: string }): boolean {
    return !!reader.registrationId && normalizeGuid(credential.clientId) === normalizeGuid(reader.registrationId) && credential.active?.thumbprintSha256 === reader.certificate
  }

  private noteRoleChange(tenantId: string, roles: string[], reader: { registrationId?: string; certificate?: string }): void {
    const credential = this.read(tenantId)
    if (!credential?.verifiedRoles || !this.sameReader(credential, reader)) return
    const verified = credential.verifiedRoles
    const added = roles.filter((role) => !verified.includes(role))
    const removed = verified.filter((role) => !roles.includes(role))
    const previous = credential.roleChange
    if (!added.length && !removed.length) {
      if (!previous) return
      delete credential.roleChange
    } else {
      if (previous && previous.added.join(" ") === added.join(" ") && previous.removed.join(" ") === removed.join(" ")) return
      credential.roleChange = { added, removed, at: this.now().toISOString() }
    }
    this.write(credential)
  }

  private read(tenantId: string): BackupReaderCredential | null {
    const tenant = normalizeGuid(tenantId)
    const key = this.store.get(EXTERNAL_KEY + tenant) !== null ? EXTERNAL_KEY : KEY
    const raw = this.store.get(key + tenant)
    if (!raw) return null
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { parsed = null }
    if (isCredential(parsed, tenant)) { parsed.verifiedRoles ??= null; return parsed }
    // A corrupt or old-schema credential must not throw into every scheduled backup: it reads
    // as "no Backup Reader", so backups fall back to the admin's sign-in as documented. The
    // raw value (which holds the private key) is set aside in the same encrypted store, not
    // deleted, so it can still be recovered.
    this.store.set(`${key}${tenant}.unreadable.${this.now().getTime()}`, raw)
    this.store.delete(key + tenant)
    console.warn(`[backup-reader] Set aside an unreadable stored credential for tenant ${tenant}.`)
    return null
  }

  private write(credential: BackupReaderCredential): void {
    const tenant = normalizeGuid(credential.tenantId)
    const external = [credential.active, credential.pending].some(key => key && kindOf(key) !== "generated")
    this.store.set((external ? EXTERNAL_KEY : KEY) + tenant, JSON.stringify(credential))
    const other = (external ? KEY : EXTERNAL_KEY) + tenant
    if (this.store.get(other) !== null) this.store.delete(other)
    this.connectionChanged?.(credential.tenantId)
  }
}

const DIFFERENT_IDENTITY = "This tenant already has a Backup Reader with a different identity. Remove it first to switch."

const newCredential = (tenantId: string): BackupReaderCredential => ({ tenantId, clientId: "", active: null, pending: null, verifiedRoles: null })

function isReaderKey(value: unknown): value is ReaderKey {
  if (!value || typeof value !== "object") return false
  const key = value as Record<string, unknown>
  const filled = (...fields: string[]) => fields.every((field) => typeof key[field] === "string" && key[field] !== "")
  if (!filled("thumbprintSha256", "notBefore", "notAfter")) return false
  if (key.kind === undefined) return filled("certificatePem", "privateKeyPem")
  if (key.kind === "windowsStore") return filled("certificatePem", "thumbprint") && (key.store === "CurrentUser" || key.store === "LocalMachine")
  return key.kind === "managedIdentity" && filled("principalId") && (key.userAssignedClientId === undefined || isGuid(key.userAssignedClientId))
}

/** Whether a stored value has the credential shape every reader of it dereferences. */
function isCredential(value: unknown, tenant: string): value is BackupReaderCredential {
  if (!value || typeof value !== "object") return false
  const credential = value as Partial<BackupReaderCredential>
  if (typeof credential.tenantId !== "string" || normalizeGuid(credential.tenantId) !== tenant) return false
  if (typeof credential.clientId !== "string") return false
  if (credential.active !== null && !isReaderKey(credential.active)) return false
  if (credential.pending !== null && !isReaderKey(credential.pending)) return false
  if (!credential.active && !credential.pending) return false
  if (credential.verifiedRoles !== undefined && credential.verifiedRoles !== null && (!Array.isArray(credential.verifiedRoles) || credential.verifiedRoles.some((role) => typeof role !== "string"))) return false
  return true
}

/**
 * Refuses a reader that can read nothing of what the tenant backs up. Its scheduled backups would
 * save nothing and still look fine, so the admin is told which services it lacks instead.
 */
function requireSomethingToRead(roles: readonly string[], selection: ServiceSelection): void {
  const backedUp = readerExcludedFolders([], selection)
  if (!backedUp.length || readerExcludedFolders(roles, selection).length < backedUp.length) return
  const services = MODULES.filter((module) => selection.services.includes(module.id) && module.areas.some((area) => area.folders.length))
  throw new BackupReaderError(
    `The Backup Reader has no permission to read ${services.map((module) => module.label).join(" or ")}, which is all this tenant backs up. Have your Entra administrator run the setup script with -Services ${services.map((module) => SCRIPT_SERVICE[module.id]).join(",")}, then verify again.`,
  )
}

/** The roles of a token a verification asked for. Azure keeps a managed identity's tokens, so its missing roles may only be late. */
function verifiedRolesOf(token: string, app: { tenantId: string; clientId: string; certificate: ReaderKey }, selection: ServiceSelection): string[] {
  try {
    return checkReaderToken(token, app, "graph", selection)
  } catch (error) {
    if (app.certificate.kind !== "managedIdentity" || !(error instanceof BackupReaderError) || !error.message.includes("is missing permissions")) throw error
    throw new BackupReaderError(`${error.message} New permissions of a managed identity can take up to a day to appear.`, { cause: error })
  }
}

/**
 * The first small read that shows a reader's token works for something the tenant backs up: the
 * test read of a service that is on and whose permission the reader holds. Undefined when it holds
 * the permission of none of them.
 */
export function readerConfidenceRead(selection: ServiceSelection, roles: readonly string[]): { label: string; path: string } | undefined {
  const module = MODULES.find((candidate) => selection.services.includes(candidate.id) && candidate.readerProbe && roles.includes(candidate.readerProbe.role))
  return module?.readerProbe && { label: module.label, path: module.readerProbe.path }
}

/**
 * Checks an app-only token before any request uses it, and returns its Graph roles. The signature is
 * not verified: MSAL received the token over TLS from Microsoft's token endpoint, so this guards
 * against a misconfigured app registration, not a forged token.
 *
 * `selection` is what the tenant backs up: it decides which roles the reader must hold. Without it,
 * the services that are on by default.
 */
export function checkReaderToken(token: string, app: { tenantId: string; clientId: string }, resource: "graph" | "storage", selection: ServiceSelection = DEFAULT_SELECTION): string[] {
  return checkReaderClaims(accessTokenClaims(token), app, resource, selection)
}

function checkReaderClaims(claims: Record<string, unknown> | undefined, app: { tenantId: string; clientId: string }, resource: "graph" | "storage", selection: ServiceSelection): string[] {
  if (!claims) {
    throw new BackupReaderError(resource === "graph"
      ? "TenuVault cannot verify the Backup Reader's Microsoft Graph roles in this token. Scheduled backups require a token with verifiable read-only roles. Check the Backup Reader in Settings."
      : "Microsoft returned a Backup Reader token the app cannot read.")
  }
  const appId = typeof claims.appid === "string" ? claims.appid : claims.azp
  if (typeof claims.tid !== "string" || normalizeGuid(claims.tid) !== normalizeGuid(app.tenantId)) throw new BackupReaderError("The Backup Reader token was issued for a different tenant.")
  if (typeof appId !== "string" || normalizeGuid(appId) !== normalizeGuid(app.clientId)) throw new BackupReaderError("The Backup Reader token was issued to a different app registration.")
  if (typeof claims.aud !== "string" || !AUDIENCES[resource].has(claims.aud)) throw new BackupReaderError("The Backup Reader token is for a different resource.")
  // Delegated tokens carry scp; the Backup Reader is only ever an application.
  if (claims.scp !== undefined || (claims.idtyp !== undefined && claims.idtyp !== "app")) throw new BackupReaderError("The Backup Reader token is not an app-only token.")
  const roles = Array.isArray(claims.roles) ? claims.roles.filter((role): role is string => typeof role === "string").sort() : []
  if (resource === "storage") return roles
  const extra = roles.filter((role) => !READER_ALLOWED_ROLES.has(role))
  if (extra.length) {
    throw new BackupReaderError(
      `The Backup Reader has permissions beyond read-only backup: ${extra.join(", ")}. Remove them from the app registration; TenuVault only uses a reader that cannot change Intune or Entra.`,
    )
  }
  const missing = readerRequiredRoles(selection).filter((role) => !roles.includes(role))
  if (missing.length) {
    throw new BackupReaderError(`The Backup Reader is missing permissions or their admin consent: ${missing.join(", ")}. Run the setup script again or grant admin consent.`)
  }
  return roles
}

/**
 * Microsoft's refusal of the certificate as a BackupReaderError naming the AADSTS code, without token or
 * key material; null for any other failure, such as a network error. With `permanentOnly`, a refusal
 * that may pass on a retry is also null, so a scheduled backup retries it like a network failure.
 */
function refused(error: unknown, options: { permanentOnly?: boolean } = {}): BackupReaderError | null {
  if (error instanceof BackupReaderError) return error
  // Azure may only be restarting its identity endpoint, so a scheduled backup tries again.
  if (error instanceof ManagedIdentityUnavailable) return options.permanentOnly ? null : new BackupReaderError(error.message, { cause: error })
  const message = error instanceof Error ? error.message : String(error)
  const code = namedSignInCode(message)
  if (!code) return null
  // The error table says which refusals no retry can fix, with what to do. Any other code, such as
  // AADSTS90033 (a transient service error) or AADSTS700024 (an assertion outside its time window,
  // for example after a clock correction), may succeed on a retry.
  const hint = signInErrorRow(code)?.reader
  if (!hint && options.permanentOnly) return null
  return new BackupReaderError(`Microsoft refused the Backup Reader (${code}). ${hint ?? "Try again in a few minutes, then check the app registration and its certificate."}`, { cause: error })
}

/** Tokens for every kind of credential, with MSAL's in-memory token cache only. */
function msalAcquire(fetchImpl: typeof fetch | undefined, sources: ReaderCredentialSources): AcquireToken {
  const apps = new Map<string, { app: ConfidentialClientApplication; proof?: StoreProof }>()
  return async ({ tenantId, clientId, certificate }, scope, options) => {
    if (certificate.kind === "managedIdentity") {
      if (!sources.managedIdentity) throw new BackupReaderError("Managed identities are not available on this computer.")
      const resource = Object.values(RESOURCES).find(candidate => scope.startsWith(candidate))
      if (!resource) throw new BackupReaderError("The Backup Reader cannot use this resource.")
      return sources.managedIdentity(resource, { clientId: certificate.userAssignedClientId, fresh: options?.fresh === true })
    }
    const key = `${tenantId}|${clientId}|${certificate.thumbprintSha256}`
    let entry = apps.get(key)
    if (!entry) {
      const proof = certificate.kind === "windowsStore" ? storeProof(tenantId, clientId, certificate, sources) : undefined
      const app = new ConfidentialClientApplication({
        auth: {
          clientId,
          authority: `https://login.microsoftonline.com/${tenantId}`,
          ...(certificate.kind === "windowsStore"
            ? { clientAssertion: () => proof!.assertion() }
            : { clientCertificate: { thumbprintSha256: certificate.thumbprintSha256, privateKey: certificate.privateKeyPem } }),
        },
        system: {
          ...(fetchImpl ? { networkClient: fetchNetworkClient(fetchImpl) } : {}),
          loggerOptions: { logLevel: LogLevel.Warning, piiLoggingEnabled: false, loggerCallback: (_level, message) => console.log("[msal reader]", signInLogCode(message) ?? "sign_in_warning") },
        },
      })
      entry = { app, proof }
      apps.set(key, entry)
    }
    // A verification proves that the key still signs now.
    if (options?.fresh) entry.proof?.forget()
    const result = await entry.app.acquireTokenByClientCredential({ scopes: [scope], skipCache: options?.fresh === true })
    if (!result?.accessToken) throw new Error("Microsoft returned no token for the Backup Reader.")
    return { accessToken: result.accessToken, expiresOn: result.expiresOn }
  }
}

interface StoreProof {
  assertion(): Promise<string>
  /** Signs again for the next request. */
  forget(): void
}

/** An assertion is used no longer than this before it expires. */
const PROOF_MARGIN_MS = 2 * 60_000

/**
 * The assertion Windows signed, used again until shortly before it expires, as MSAL does with a
 * certificate whose key it has. MSAL asks for it on every request, also when it then answers from its
 * token cache, and a signature costs a helper process and up to a second of the TPM's time.
 * The padding a key supports is remembered.
 */
function storeProof(tenantId: string, clientId: string, certificate: StoreCertificate, sources: ReaderCredentialSources): StoreProof {
  let padding: AssertionPadding | undefined
  let current: Promise<{ assertion: string; expiresAt: number }> | undefined
  const create = async () => {
    if (!sources.sign) throw new BackupReaderError("Certificates from the Windows certificate store are available on Windows.")
    const { sign } = sources
    const signed = await certificateAssertion({
      tenantId, clientId, certificatePem: certificate.certificatePem, padding,
      sign: (data, wanted) => sign(certificate, data, wanted),
    }).catch((error: unknown) => {
      // Windows refused the key, which neither a retry nor Microsoft can fix.
      throw new BackupReaderError(error instanceof Error ? error.message : "Windows could not sign with the Backup Reader's certificate.", { cause: error })
    })
    padding = signed.padding
    return signed
  }
  return {
    async assertion() {
      for (;;) {
        const pending = current
        const known = pending && await pending.catch(() => undefined)
        if (known && known.expiresAt - PROOF_MARGIN_MS > Date.now()) return known.assertion
        // Requests that arrive together share one signature: only the first of them signs.
        if (current !== pending) continue
        const started = create()
        current = started
        return (await started).assertion
      }
    },
    forget() { current = undefined },
  }
}
