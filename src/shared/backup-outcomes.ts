import { maskedItemsNeedingRestoreAccess } from "./intune/scope"
import { LARGE_STORAGE_UNAVAILABLE } from "./backup-storage"
/**
 * How each type a backup was asked to cover ended, and whether the run covered all of them.
 *
 * Every selected type ends in exactly one outcome. The manifest status says whether the backup can
 * be used; the outcomes say what it holds. A type of a service that is off, or that the backup scope
 * leaves out, is not selected and has no outcome.
 *
 * Pure, so the engine, the result views and tests read the same rules.
 */

import { typeForFolder, type AnswerPattern } from "./intune/registry"
import type { BackupCoverageIssue } from "./tenant-connection"
import type { ModuleId } from "./services/modules"

/**
 * Why a selected type was left out:
 * - permission: the app registration or the Backup Reader lacks the permission or its admin consent.
 * - role: the permission is granted, but the signed-in account has no role that may read the type.
 * - license: the tenant has no license for the product, or never set it up (not onboarded).
 * - appOnly: the type needs the Backup Reader and cannot be read by a signed-in admin.
 * - signedIn: Microsoft Graph lets only a signed-in admin read the type, and the run had none.
 */
export type SkipCause = "permission" | "role" | "license" | "signedIn" | "appOnly" | "storage"

interface OutcomeOf<Kind extends string> {
  folder: string
  /** The service the type belongs to. */
  service: ModuleId | null
  outcome: Kind
}

/** What Microsoft Graph answered, when an answer decided the outcome. */
interface Answered {
  status?: number
  code?: string
}

export type TypeOutcome =
  /** Every object of the type was saved; `saved` is 0 for a type the tenant has none of. */
  | (OutcomeOf<"saved"> & { saved: number })
  /** The tenant never set the type up, which is a complete answer. */
  | OutcomeOf<"notConfigured">
  | (OutcomeOf<"skipped"> & Answered & {
      cause: SkipCause
      reason: string
      /** Left out before any request, because the Backup Reader does not read the type. */
      reader?: true
      /** Objects saved before a read was refused; they stay in the backup. */
      saved?: number
    })
  /** The type, or some of its objects, could not be read; `saved` is what the backup holds of it. */
  | (OutcomeOf<"failed"> & Answered & { error: string; saved: number })

/** Whether every selected type was read, found not configured, or belongs to an unavailable optional product. */
export type Coverage = "complete" | "incomplete"

/** The outcomes of one backup run. The run ID is the one in the backup's manifest and ownership marker. */
export interface RunOutcomes {
  runId: string
  tenantId: string
  /** Whose sign-in read the tenant, so outcomes of an admin and of the Backup Reader are never compared. */
  authMode: "delegated" | "app-only"
  trigger: "manual" | "scheduled" | "tray"
  startedAt: string
  endedAt: string
  /** The manifest status, or the status of a run that stopped before its manifest. */
  status: string
  coverage: Coverage
  types: TypeOutcome[]
}

/** What the cloud backup runbook records when its identity lacks an optional Intune permission, here so it is translated. */
export const CLOUD_PKI_CLOUD_PERMISSION = "Cloud PKI was not read. The managed identity needs DeviceManagementCloudCA.Read.All."
export const WINDOWS_365_CLOUD_PERMISSION = "Windows 365 was not read. The managed identity needs CloudPC.Read.All."

/** What says nothing about a run: an optional product the tenant does not have, or the part of it that only a signed-in admin can read. */
const optionalSkip = (type: TypeOutcome) => type.outcome === "skipped" && (type.cause === "license" || type.cause === "signedIn") && !!typeForFolder(type.folder)?.optionalAvailabilityReason

/** The same in a manifest entry, and an optional product left out for a permission nobody granted, before any request. */
export function expectedOptionalSkip(entry: { Folder?: unknown; Outcome?: unknown; Cause?: unknown; Status?: unknown; Saved?: unknown } | null | undefined): boolean {
  return entry?.Outcome === "skipped" && typeof entry.Folder === "string" && !!typeForFolder(entry.Folder)?.optionalAvailabilityReason && !entry.Saved
    && (entry.Cause === "license" || entry.Cause === "signedIn" || (entry.Cause === "permission" && entry.Status === undefined))
}

export function coverageOf(types: readonly TypeOutcome[]): Coverage {
  return types.every(type => type.outcome === "saved" || type.outcome === "notConfigured" || optionalSkip(type)) ? "complete" : "incomplete"
}

/**
 * Whether a run read nothing: it selected at least one type, none of them ended as saved or as not
 * configured, and the backup holds no object of any. Such a run failed, whatever the reason of each
 * type: a backup that holds nothing must not pass for one that worked. A run whose types are all
 * empty or not configured did read the tenant, and a run without a selected type had nothing to read.
 */
export function nothingRead(types: readonly TypeOutcome[]): boolean {
  // A run that could read none of its types by design holds nothing either.
  if (types.length > 0 && types.every((type) => type.outcome === "skipped" && type.cause === "signedIn")) return true
  // An optional product hides nothing of the rest.
  const rest = types.filter((type) => !optionalSkip(type))
  return rest.length > 0 && rest.every((type) => (type.outcome === "skipped" || type.outcome === "failed") && !type.saved)
}

/** The outcomes as a backup's manifest records them, in the manifest's own naming. */
export function manifestOutcomes(types: readonly TypeOutcome[]): Array<Record<string, unknown>> {
  return types.map((type) => ({
    Folder: type.folder,
    Outcome: type.outcome,
    ...("saved" in type && type.saved !== undefined ? { Saved: type.saved } : {}),
    ...(type.outcome === "skipped" ? { Cause: type.cause, Reason: type.reason, ...(type.reader ? { Reader: true } : {}) } : {}),
    ...(type.outcome === "failed" ? { Error: type.error } : {}),
    ...((type.outcome === "skipped" || type.outcome === "failed") && type.status !== undefined ? { Status: type.status } : {}),
    ...((type.outcome === "skipped" || type.outcome === "failed") && type.code ? { Code: type.code } : {}),
  }))
}

/**
 * What a backup's manifest says about its coverage: null for a backup of a version that did not
 * record it, and the folders of the selected types that were not read in full.
 */
/** Older manifests can record complete coverage alongside profiles that still need restore access. */
export function recordedCoverage(metadata: { Coverage?: unknown; MaskedSecretItems?: unknown } | null | undefined): unknown {
  return maskedItemsNeedingRestoreAccess(metadata?.MaskedSecretItems).length ? "Incomplete" : metadata?.Coverage
}

export function manifestCoverage(metadata: { Coverage?: unknown; Outcomes?: unknown; MaskedSecretItems?: unknown } | null | undefined): { coverage: Coverage | null; notRead: string[]; notReadReasons?: Record<string, string>; notReadCauses?: Record<string, BackupCoverageIssue>; emptyTypes?: string[]; signedInOnly?: string[] } {
  const recorded = recordedCoverage(metadata)
  const coverage = recorded === "Complete" ? "complete" : recorded === "Incomplete" ? "incomplete" : null
  const entries = Array.isArray(metadata?.Outcomes) ? metadata.Outcomes : []
  const notRead: string[] = []
  const reasons: Array<[string, string]> = []
  const causes: Array<[string, BackupCoverageIssue]> = []
  const emptyTypes: string[] = []
  const signedInOnly: string[] = []
  for (const entry of entries) {
    const { Folder, Outcome, Saved, Reason, Error, Cause } = entry && typeof entry === "object" ? (entry as { Folder?: unknown; Outcome?: unknown; Saved?: unknown; Reason?: unknown; Error?: unknown; Cause?: unknown }) : {}
    if (typeof Folder !== "string") continue
    if (Outcome === "notConfigured" || (Outcome === "saved" && Saved === 0)) emptyTypes.push(Folder)
    if (Outcome !== "skipped" && Outcome !== "failed") continue
    notRead.push(Folder)
    if (Outcome === "skipped" && Cause === "signedIn" && typeForFolder(Folder)?.optionalAvailabilityReason) signedInOnly.push(Folder)
    if (Outcome === "skipped" && (Cause === "permission" || Cause === "role" || Cause === "license")) causes.push([Folder, Cause])
    const reason = Outcome === "skipped" ? Reason : Error
    if (typeof reason === "string" && reason.trim()) reasons.push([Folder, reason])
  }
  return {
    coverage, notRead,
    ...(reasons.length ? { notReadReasons: Object.fromEntries(reasons) } : {}),
    ...(causes.length ? { notReadCauses: Object.fromEntries(causes) } : {}),
    ...(emptyTypes.length ? { emptyTypes } : {}),
    // A documented exception: no permission changes it, and it does not make the coverage incomplete.
    ...(signedInOnly.length ? { signedInOnly } : {}),
  }
}

/** A refused request as the classifier sees it. */
export interface RefusedAnswer {
  status: number
  code?: string
  message?: string
}

export type Verdict = { outcome: "notConfigured" } | { outcome: "skipped"; cause: SkipCause } | { outcome: "failed" }

export interface AnswerContext {
  /** The type's own answers that mean it was never set up. */
  notConfigured?: readonly AnswerPattern[]
  /** Availability answers declared for the type's own list request only. An explicit empty list disables heuristic license classification. */
  unavailable?: readonly AnswerPattern[]
  /** Whether the sign-in's token holds the permission the type needs; undefined when the token could not be read. */
  held?: boolean
  grantUnknown?: boolean
  mode: "delegated" | "app-only"
}

const matches = (pattern: AnswerPattern, answer: RefusedAnswer) =>
  pattern.status === answer.status &&
  (pattern.code === undefined || pattern.code.toLowerCase() === answer.code?.toLowerCase()) &&
  (pattern.message === undefined || (answer.message ?? "").toLowerCase().includes(pattern.message.toLowerCase()))

/** Microsoft names the permissions a request lacks in several wordings. */
const NAMES_PERMISSION = /required (application )?(roles|permissions|scopes)|missing application roles|missing permission scope|PermissionScopeNotGranted/i
/** A product the tenant has no license for, or never set up. */
const NOT_AVAILABLE = /licen[cs]e|not onboarded|is not active|not provisioned/i
/** The sign-in itself was refused, which no permission fixes. */
const TOKEN_REFUSED = /InvalidAuthenticationToken|token (has |is )?expired|token validation/i

/**
 * Whether a refused read says that Microsoft no longer accepts the sign-in itself: a 401 that names
 * a token error. No type is at fault then. Every read after it fails the same way, so it ends the
 * backup, whichever service it came from.
 */
export function signInRefused(answer: RefusedAnswer): boolean {
  return answer.status === 401 && TOKEN_REFUSED.test(`${answer.code ?? ""} ${answer.message ?? ""}`)
}

/**
 * What a refused read means for the type it belongs to. The rules follow the answers recorded from
 * the lab tenant (test/fixtures/graph-answers.ts): Microsoft Graph does not answer a missing
 * permission the same way everywhere, and it answers a missing license or a setting that was never
 * made with the same status codes.
 */
export function classifyAnswer(answer: RefusedAnswer, context: AnswerContext): Verdict {
  if (context.notConfigured?.some((pattern) => matches(pattern, answer))) return { outcome: "notConfigured" }
  if (context.unavailable?.some((pattern) => matches(pattern, answer))) return { outcome: "skipped", cause: "license" }
  const said = `${answer.code ?? ""} ${answer.message ?? ""}`
  if (answer.status === 401) {
    if (/app-only/i.test(said)) return { outcome: "skipped", cause: "signedIn" }
    // Some endpoints answer a missing permission with 401, one of them with an HTML page.
    return signInRefused(answer) || context.grantUnknown ? { outcome: "failed" } : { outcome: "skipped", cause: "permission" }
  }
  if ((answer.status === 403 || answer.status === 400) && NOT_AVAILABLE.test(said)) return context.unavailable === undefined ? { outcome: "skipped", cause: "license" } : { outcome: "failed" }
  if (answer.status !== 403) return { outcome: "failed" }
  if (context.grantUnknown) return { outcome: "failed" }
  if (NAMES_PERMISSION.test(said)) return { outcome: "skipped", cause: "permission" }
  // Refused although the token holds the permission: for a signed-in admin that is the account's role.
  return { outcome: "skipped", cause: context.held && context.mode === "delegated" ? "role" : "permission" }
}

export interface ReasonContext {
  /** The service's name, such as "Entra ID". */
  service: string
  /** Guidance on the roles that can read the service. */
  roles?: string
  mode: "delegated" | "app-only"
  /** The name of the Settings card that shows permissions. */
  settingsPage: string
  /** The relevant read permission when a refusal leaves the token's permissions uncertain. */
  permission?: string
}

/** In the order a tie is settled: the cause an admin can fix first. */
const CAUSES: readonly SkipCause[] = ["permission", "role", "license", "signedIn", "appOnly", "storage"]

/**
 * What a run says when every selected type was left out, so it read nothing: that, and the cause
 * most of the types share. The reason of each type stays with the type.
 */
export function nothingReadReason(types: readonly TypeOutcome[], context: Pick<ReasonContext, "mode" | "settingsPage">): string {
  const causes = types.flatMap((type) => (type.outcome === "skipped" ? [type.cause] : []))
  const count = (cause: SkipCause) => causes.filter((entry) => entry === cause).length
  const main = CAUSES.reduce((most, cause) => (count(cause) > count(most) ? cause : most))
  const because = {
    permission: `the ${context.mode === "app-only" ? "Backup Reader" : "TenuVault app registration"} may lack the permission or its admin consent`,
    role: "your account may have no role that can read it",
    license: "the tenant has no license for the product or never set it up",
    signedIn: "only a signed-in admin can read it",
    appOnly: "it needs the Backup Reader; a signed-in admin cannot read it",
    storage: "storage is not provisioned for large backups",
  }[main]
  const leftOut = types.length === 1 ? "The selected type was left out" : `Every selected type was left out${count(main) === types.length ? "" : ", most of them"}`
  if (main === "storage") return `Nothing could be read. ${LARGE_STORAGE_UNAVAILABLE}`
  return `Nothing could be read. ${leftOut} because ${because}.${main === "permission" ? ` ${context.settingsPage} in Settings shows what is missing.` : ""}`
}

/** Why a type was left out, for the backup result. */
export function skipReason(cause: SkipCause, context: ReasonContext): string {
  const refusedApp = context.mode === "app-only" ? "Backup Reader" : "TenuVault app registration"
  switch (cause) {
    case "storage": return LARGE_STORAGE_UNAVAILABLE
    case "appOnly":
      return "This type needs the Backup Reader; a signed-in admin cannot read it."
    case "signedIn":
      return "Microsoft Graph lets only a signed-in admin read this type, so the Backup Reader leaves it out. Manual backups include it."
    case "license":
      return "This tenant is not set up for it. Microsoft answers this when the product has no license in the tenant or was never set up."
    case "role":
      return `Microsoft refused the read although the permission is granted. Your account may not have a role that can read ${context.service}${context.roles ? ` (${context.roles.split(";")[0]})` : ""}.`
    case "permission":
      return `Microsoft refused the read. The ${refusedApp} may lack ${context.permission ? `${context.permission}, or admin consent for one of them` : "the permission or admin consent for it"}. ${context.settingsPage} in Settings shows what is missing.`
  }
}
