import { createHash } from "node:crypto"
import { comparableSnapshot } from "../../../shared/intune/compare"
import { buildRestorePlan, writeBlocker } from "../../../shared/intune/restore-plan"
import { cleanAssignment, typeForFolder, type IntuneType, type Item, type Json } from "../../../shared/intune/registry"
import { MAX_SETTING_LEAVES, settingValues, type SettingLeaf } from "../../../shared/frameworks/setting-summary"
import type { ListedRecord } from "../contracts"

/**
 * Pure model of the internal change-set write engine: record shapes, hashing, diffing, sanitizing,
 * read-back comparison and the explanations shown before confirmation. No Electron, no
 * network, so every rule here is unit tested directly. The engine (engine.ts) adds Graph,
 * storage and the backup.
 */

export type OperationAction = "create" | "update" | "delete"

/**
 * Operation types the engine can apply, by registry folder. A new type is added here only
 * after its create, update and delete requests and its read-back were verified.
 */
export const SUPPORTED_OPERATIONS: Readonly<Record<string, readonly OperationAction[]>> = {
  ConfigurationPolicies: ["create", "update", "delete"],
  CompliancePolicies: ["create", "update", "delete"],
  DeviceConfigurations: ["create", "update", "delete"],
  EndpointSecurityIntents: ["create", "update", "delete"],
  PowerShellScripts: ["create", "update", "delete"],
  ShellScripts: ["create", "update", "delete"],
  Remediations: ["create", "update", "delete"],
  FeatureUpdateProfiles: ["create", "update", "delete"],
}

/** Most operations in one change set; keeps review, capture and storage bounded. */
export const MAX_OPERATIONS = 25
/** Diff entries kept per operation; the full content stays in the frozen proposal. */
export const MAX_DIFF_ENTRIES = 150
const MAX_DIFF_VALUE = 160

export const REDACTED = "[redacted by TenuVault]"

/** Where a proposed configuration came from, for the record. Never a token or secret. */
export interface OperationSource {
  tenantId: string | null
  objectId: string | null
  /** Version of the source, such as the object's lastModifiedDateTime or a backup folder. */
  version: string | null
  /** Plain label, such as "Backup backup-2026-09-30-101500" or "Development tenant". */
  label: string
}

export interface DiffEntry {
  path: string
  change: "added" | "removed" | "changed"
  before?: string
  after?: string
  /** The Settings Catalog definition the changed value sits in, so a view can name it; older entries have none. */
  definitionId?: string
  /** For an added or removed setting or policy: its Settings Catalog values, read before the value was shortened. */
  beforeSettings?: SettingLeaf[]
  afterSettings?: SettingLeaf[]
  /** How many values the side holds in total; more than the list holds when the list was cut. */
  beforeSettingsTotal?: number
  afterSettingsTotal?: number
  /** A text value longer than the shortened `before` or `after`, kept whole up to MAX_DIFF_TOKEN characters, so a choice keeps its option id for its label. */
  beforeToken?: string
  afterToken?: string
}

/** Longest whole text value kept next to a shortened one. */
export const MAX_DIFF_TOKEN = 1000

/** Setting values kept across all entries of one diff, so a change set stays bounded. */
export const MAX_DIFF_SETTING_LEAVES = 2000

/** One frozen operation of a change set, without its (possibly large) content. */
export interface ChangeOperation {
  /** Stable key within the change set, "op-1", "op-2" and so on. */
  key: string
  folder: string
  action: OperationAction
  /** The existing object in the target tenant for update and delete; null for create. */
  targetId: string | null
  name: string
  source: OperationSource | null
  /** sha256 of the frozen proposed body (canonical JSON), null for delete. */
  proposedHash: string | null
  /**
   * Whether the operation sets assignments. False leaves assignments untouched on update and
   * creates the object unassigned; assignments are only set after a separate targeting review.
   */
  /** Assignment-only update. The merge was prepared against this exact live snapshot. */
  cisRoots?: string[]
  cisBase?: string
  assignmentBase?: string
  setsAssignments: boolean
  /** sha256 of the reviewed, target-resolved assignments, null when not set. */
  assignmentsHash: string | null
  /** Proposed diff against the target state seen when the change set was created. */
  diff: DiffEntry[]
  diffTruncated: boolean
  /** What the write cannot do, for the review. */
  notes?: string[]
}

/** A reference to a dependency the operations rely on, already resolved in the target. */
export interface DependencyRef {
  kind: "group" | "filter" | "scopeTag" | "reusableSetting" | "other"
  sourceId: string | null
  targetId: string | null
  name: string | null
  /** "verified" read in the target; "unknown" could not be read (for example groups without group read access). */
  state: "verified" | "unknown"
}

export type OperationStatus = "approval" | "pending" | "writing" | "verified" | "failed" | "uncertain"

export interface OperationResult {
  partial?: boolean
  status: OperationStatus
  /** The object written (created ID, or the updated or deleted ID). */
  objectId: string | null
  message: string | null
  readBack: "match" | "differs" | "denied" | "missing" | null
  /** For a verified create or update: snapshotHash of the object the verifying read saw. */
  readBackHash?: string
  attempts: number
  at: string | null
}

export interface ChangeSetReview {
  decision: "approved" | "rejected"
  /** The exact content the reviewer saw. */
  contentHash: string
  /** Target state the reviewer saw: combined fingerprint and one per operation. */
  targetFingerprint: string
  operationFingerprints: Record<string, string>
  observedAt: string
  reviewer: string | null
  actor: string | null
  note: string | null
  decidedAt: string
}

export type ChangeSetStatus =
  | "in-review"
  | "approved"
  | "rejected"
  | "stale"
  | "applying"
  | "applied"
  | "partial"
  | "failed"
  | "uncertain"

/**
 * A change set as stored in DOMAINS.changeSets under its target tenant. Content (proposed
 * bodies, assignments, pre-change snapshots) lives in immutable content records referenced by
 * `proposalId` and `preChange.captureId`, so progress updates never copy it into history.
 */
export interface ChangeSetRecord extends ListedRecord {
  undoIncomplete?: boolean
  dialogSession?: string
  cisCheck?: {
    runId: string
    state: "pending" | "unavailable" | "checked"
    failures?: number
    retryAt?: number
    reason?: "access" | "plan" | "pack" | "history" | "read"
    historyLimit?: "count" | "size"
    historyUpdatedAt?: string
    findings?: Array<Pick<import("../../../shared/frameworks/policies").Finding, "key" | "settingId" | "status"> & {
      scope: Array<Pick<import("../../../shared/frameworks/policies").Observation, "policyName" | "targeting">>
    }>
  }
  status: ChangeSetStatus
  kind: "change" | "rollback"
  /** The workflow that created it and its record, for example { workflow: "promotion", recordId }. */
  origin: { workflow: string; recordId: string | null }
  targetTenantId: string
  sourceTenantId: string | null
  sourceVersion: string | null
  ticket: string | null
  operations: ChangeOperation[]
  dependencies: DependencyRef[]
  proposalId: string
  contentHash: string
  review: ChangeSetReview | null
  preChange: {
    capturedAt: string
    /** Backup folder of the successful pre-change backup; null when a Sync apply skipped the backup. */
    backupFolder: string | null
    captureId: string
    /** Per operation: whether the object existed and whether values were redacted. */
    objects: Array<{ key: string; objectId: string | null; name: string; state: "present" | "absent"; redacted: boolean; sameNameIds: string[] }>
  } | null
  results: Record<string, OperationResult>
  /**
   * The backup choice of the first claimed apply. Every later apply or retry of this change set
   * uses it; a request naming another choice is refused. Absent before the first apply, and on
   * change sets stored before it was recorded.
   */
  backupChoice?: "new" | "none"
  rollbackOf: string | null
  attempts: number
  lastError: string | null
}

/** Immutable content of a change set (domain CONTENT_DOMAIN). */
export interface ChangeSetContent {
  title: string
  status: "frozen"
  summary: string
  kind: "proposal" | "capture"
  changeSetId: string | null
  /** Per operation key. Proposal: proposed body and assignments. Capture: pre-change snapshot. */
  entries: Record<string, { body: Item | null; assignments: Item[] | null }>
}

// ---------------------------------------------------------------------------------------------
// Hashing

/** JSON with object keys sorted and undefined members left out, so equal content hashes equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`
  }
  return JSON.stringify(value ?? null)
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function hashOf(value: unknown): string {
  return sha256(canonicalJson(value))
}

/**
 * The hash approval binds to: everything that decides what is written where. Titles, tickets,
 * reviewer and progress are metadata and left out; changing any operation, its content hash,
 * the target, the source version or dependencies changes the hash.
 */
export function contentHashOf(record: Pick<ChangeSetRecord, "kind" | "targetTenantId" | "sourceTenantId" | "sourceVersion" | "operations" | "dependencies" | "rollbackOf">): string {
  return hashOf({
    kind: record.kind,
    targetTenantId: record.targetTenantId.toLowerCase(),
    sourceTenantId: record.sourceTenantId?.toLowerCase() ?? null,
    sourceVersion: record.sourceVersion,
    operations: record.operations.map(({ key, folder, action, targetId, name, proposedHash, setsAssignments, assignmentsHash, assignmentBase, cisBase, cisRoots }) => ({ key, folder, action, targetId, name, proposedHash, setsAssignments, assignmentsHash, ...(assignmentBase ? { assignmentBase } : {}), ...(cisBase ? { cisBase } : {}), ...(cisRoots ? { cisRoots } : {}) })),
    dependencies: record.dependencies,
    rollbackOf: record.rollbackOf,
  })
}

/** sha256 of a live object as stored and compared: sanitized, without volatile properties. */
export function snapshotHash(type: IntuneType, live: Item): string {
  return hashOf(comparableSnapshot(sanitizeSnapshot(type, live).snapshot))
}

/** The combined target fingerprint of per-operation fingerprints. */
export function combinedFingerprint(perOperation: Record<string, string>): string {
  return hashOf(perOperation)
}

/**
 * Fingerprint of one operation's target state. Update and delete: the sanitized live object
 * (configuration and assignments) or "missing". Create: the IDs of objects of that type with
 * the same name, so a concurrent creation of the same name invalidates the review.
 */
export function operationFingerprint(action: OperationAction, observed: { snapshot: Item | null; sameNameIds: string[] }): string {
  if (action === "create") return hashOf({ sameName: [...observed.sameNameIds].map((id) => id.toLowerCase()).sort() })
  return observed.snapshot ? hashOf(comparableSnapshot(observed.snapshot)) : "missing"
}

// ---------------------------------------------------------------------------------------------
// Sanitizing

/**
 * A copy safe to store in local records: values the registry marks as secrets and Settings
 * Catalog secret values are replaced, and `redacted` says so. A redacted snapshot cannot be
 * written back as is; rollback of that object is reported as unsupported.
 */
export function sanitizeSnapshot(type: IntuneType, snapshot: Item): { snapshot: Item; redacted: boolean } {
  const copy = structuredClone(snapshot)
  let redacted = false
  for (const secret of type.secrets?.(copy) ?? []) {
    secret.apply(REDACTED)
    redacted = true
  }
  const walk = (value: Json): void => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (!value || typeof value !== "object") return
    const kind = value["@odata.type"]
    if (typeof kind === "string" && /SecretSettingValue$/i.test(kind) && "value" in value) {
      value.value = REDACTED
      redacted = true
    }
    for (const key of Object.keys(value)) walk(value[key] ?? null)
  }
  walk(copy)
  return { snapshot: copy, redacted }
}

/**
 * True when content holds a value as Intune returns it masked: a Settings Catalog secret (read back
 * as an encrypted value token) or a "****" mask. Writing either back would replace the real secret,
 * so the engine refuses it whatever workflow built the content.
 */
export function containsSecret(value: Json | undefined): boolean {
  if (Array.isArray(value)) return value.some(containsSecret)
  if (!value || typeof value !== "object") return false
  const kind = value["@odata.type"]
  if ((typeof kind === "string" && /SecretSettingValue$/i.test(kind)) || value.value === "****") return true
  return Object.values(value).some(containsSecret)
}

/** True when a snapshot still carries a redaction marker (it must not be written). */
export function containsRedaction(value: Json | undefined): boolean {
  return JSON.stringify(value ?? null).includes(REDACTED)
}

// ---------------------------------------------------------------------------------------------
// Bodies, diff and read-back

/**
 * The content as a change set sends and compares it, with an empty text where Intune does not take null (lab, 2026-12-23):
 * the description of a PowerShell script or a remediation, which also ignores one of only spaces, and the second script of
 * a remediation that only detects. Not in the registry, because the normal restore compares with the backup as it is.
 */
export function withEmptyTexts(type: IntuneType, content: Item): Item {
  const blank = (key: string) => key in content && !String(content[key] ?? "").trim()
  const keys = type.folder === "PowerShellScripts" ? (content.description === null ? ["description"] : [])
    : type.folder === "Remediations" ? ["description", "remediationScriptContent"].filter(blank) : []
  return keys.length ? { ...content, ...Object.fromEntries(keys.map((key) => [key, ""])) } : content
}

/** The body Graph receives for a snapshot: read-only fields and annotations removed. */
export function writableBody(type: IntuneType, snapshot: Item): Item {
  const { assignments: _assignments, ...rest } = snapshot
  return buildRestorePlan(type, withEmptyTexts(type, rest as Item), { includeAssignments: false }).create.body
}

/** Settings arrays turned into objects by keyed(): read-back needs the same settings, none extra. */
const keyedSettings = new WeakSet<object>()

/** Arrays of settings are compared by their definition, not by position. */
function keyed(value: Json): Json {
  if (Array.isArray(value) && value.length && value.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as Item).settingInstance === "object")) {
    const result: Item = {}
    for (const entry of value as Item[]) {
      const instance = entry.settingInstance as Item | null
      const id = typeof instance?.settingDefinitionId === "string" ? instance.settingDefinitionId : `#${Object.keys(result).length}`
      result[id in result ? `${id}#${Object.keys(result).length}` : id] = keyed(entry)
    }
    keyedSettings.add(result)
    return result
  }
  if (Array.isArray(value)) return value.map(keyed)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, keyed(entry)]))
  return value
}

/** Scripts and feature updates: reviewed property by property when new, and checked for their write permission first. */
export const READ_IN_FULL = new Set(["PowerShellScripts", "ShellScripts", "Remediations", "FeatureUpdateProfiles"])

/** What Microsoft Graph always returns for these types, so a missing one means an incomplete answer (lab, 2026-12-23). */
const ALWAYS_RETURNED: Readonly<Record<string, readonly string[]>> = {
  PowerShellScripts: ["displayName", "description", "roleScopeTagIds", "fileName", "scriptContent", "runAsAccount", "enforceSignatureCheck", "runAs32Bit"],
  ShellScripts: ["displayName", "description", "roleScopeTagIds", "fileName", "scriptContent", "runAsAccount", "executionFrequency", "retryCount", "blockExecutionNotifications"],
  Remediations: ["displayName", "description", "roleScopeTagIds", "publisher", "detectionScriptContent", "remediationScriptContent", "runAsAccount", "enforceSignatureCheck", "runAs32Bit"],
  FeatureUpdateProfiles: ["displayName", "description", "roleScopeTagIds", "featureUpdateVersion", "installFeatureUpdatesOptional", "installLatestWindows10OnWindows11IneligibleDevice", "rolloutSettings"],
}

/**
 * Why an object of these types cannot be copied, replaced or put back: an update leaves out what the
 * snapshot lacks, so the old value would stay although the review shows it as removed.
 */
export function incompleteReason(folder: string, name: string, snapshot: Item): string | undefined {
  // A script is never empty, apart from the second one of a remediation that only detects.
  const blank = (key: string) => (key === "scriptContent" || key === "detectionScriptContent") && !String(snapshot[key] ?? "").trim()
  const missing = (ALWAYS_RETURNED[folder] ?? []).filter((key) => snapshot[key] === undefined || blank(key))
  return missing.length ? `Intune did not return every value of "${name}" (${missing.join(", ")}). Try again later.` : undefined
}

/** Longest part of a script shown on one side of a difference. */
const MAX_SCRIPT_DIFF = 1500

/** A script Graph holds as base64, as text with its encoding and line ends; undefined for anything else. */
function scriptText(value: Json | undefined): { text: string; format: string } | undefined {
  if (typeof value !== "string" || !value) return undefined
  const bytes = Buffer.from(value, "base64")
  if (bytes.toString("base64").replace(/=+$/, "") !== value.replace(/=+$/, "")) return undefined
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? "LE" : bytes[0] === 0xfe && bytes[1] === 0xff ? "BE" : undefined
  let text = wide ? new TextDecoder(`utf-16${wide.toLowerCase()}`).decode(bytes) : bytes.toString("utf8")
  // An older Windows script in the system code page. Other binary content is not shown as text.
  const ansi = !wide && !Buffer.from(text, "utf8").equals(bytes)
  if (ansi && bytes.includes(0)) return undefined
  if (ansi) text = new TextDecoder("windows-1252").decode(bytes)
  const marked = text.startsWith("\ufeff")
  const ends = text.includes("\r\n") ? /(?<!\r)\n/.test(text) ? "CRLF/LF" : "CRLF" : "LF"
  return { text: marked ? text.slice(1) : text, format: `${wide ? `UTF-16 ${wide}` : ansi ? "ANSI" : marked ? "UTF-8 BOM" : "UTF-8"}, ${ends}` }
}

/** Characters nobody sees, or that turn the reading direction, by their code: they can hide what a script does. A text that looks like such a code is told apart. */
const visible = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u240d\u2800]|(?! )\p{Zs}|<(?=U\+)/gu, (character) =>
  character === "\n" || character === "\t" ? character : `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`)

/** The first lines, of those both scripts have in common at their start or end, whose line end changed. */
function changedEnding(before: string, after: string, start: number, end: number): { before: string; after: string } | undefined {
  const [was, is] = [before.match(/\r?\n/g) ?? [], after.match(/\r?\n/g) ?? []] as [string[], string[]]
  const pairs: Array<[number, number]> = []
  const head = Math.min(start, was.length, is.length)
  for (let index = 0; index < head; index++) pairs.push([index, index])
  for (let offset = Math.min(end - 1, was.length - head, is.length - head); offset > 0; offset--) pairs.push([was.length - offset, is.length - offset])
  const changed = pairs.filter(([a, b]) => was[a] !== is[b])
  if (!changed.length) return undefined
  const names = (all: string[], side: 0 | 1) => [...changed.slice(0, 3).map((pair) => `[${pair[side] + 1}] ${all[pair[side]] === "\r\n" ? "CRLF" : "LF"}`), ...(changed.length > 3 ? ["..."] : [])].join(", ")
  return { before: names(was, 0), after: names(is, 1) }
}

/**
 * Both sides of a changed script as text, because the encoded content says nothing in a review:
 * the lines from the first to the last difference, with their numbers. `cut` is true when a side is longer than what is shown.
 */
function scriptDifference(before: Json | undefined, after: Json | undefined): { before?: string; after?: string; cut: boolean } | undefined {
  const sides = [before, after].map(scriptText)
  const [a, b] = sides
  if ((!a && before) || (!b && after) || (!a && !b)) return undefined
  const lines = sides.map((side) => side?.text.split(/\r?\n/) ?? [])
  const [from, to] = lines as [string[], string[]]
  // Whether the format alone would not say which line end changed: both use the same kind, or one mixes them.
  const sameEnds = !!a && !!b && (a.format.split(", ").at(-1) === b.format.split(", ").at(-1) || [a, b].some((side) => side.format.endsWith("CRLF/LF")))
  // The same lines: only the encoding or the line ends differ, which can stop a script on macOS.
  if (a && b && from.length === to.length && from.every((line, index) => line === to[index])) {
    const ending = sameEnds ? changedEnding(a.text, b.text, from.length, 0) : undefined
    if (a.format !== b.format) return { before: [a.format, ending?.before].filter(Boolean).join(", "), after: [b.format, ending?.after].filter(Boolean).join(", "), cut: false }
    return ending ? { ...ending, cut: false } : undefined
  }
  let first = 0
  let last = 0
  if (a && b) {
    while (first < Math.min(from.length, to.length) && from[first] === to[first]) first++
    while (last < Math.min(from.length, to.length) - first && from.at(-1 - last) === to.at(-1 - last)) last++
  }
  // The first different character of a long line is never cut away.
  let skip = 0
  if (a && b && first < from.length - last && first < to.length - last) {
    const [was, is] = [visible(from[first] ?? ""), visible(to[first] ?? "")]
    while (skip < was.length && was[skip] === is[skip]) skip++
  }
  skip = skip > 200 ? skip - 100 : 0
  let cut = false
  const ending = a && b && sameEnds ? changedEnding(a.text, b.text, from.length === to.length ? from.length : first, last) : undefined
  const shown = (all: string[], side: { format: string; text: string }, end: string | undefined) => {
    // In a script that mixes line ends, the lines that end in CRLF carry a sign.
    const ends: string[] = side.format.endsWith("CRLF/LF") ? side.text.match(/\r?\n/g) ?? [] : []
    const part = all.map((line, index) => index < first || index >= all.length - last ? line : `${visible(line)}${ends[index] === "\r\n" ? "\u240d" : ""}`).slice(first, all.length - last)
    // A changed encoding or line end is named with the text, because it can stop the whole script.
    const label = [a && b && a.format !== b.format ? side.format : "", end ?? ""].filter(Boolean).join(", ")
    const format = label ? `(${label}) ` : ""
    if (!part.length) return format.trim()
    const text = `${skip ? "..." : ""}${part.join("\n").slice(skip)}`
    if (text.length > MAX_SCRIPT_DIFF) cut = true
    return `${format}[${first + 1}${part.length > 1 ? `-${first + part.length}` : ""}] ${text.length > MAX_SCRIPT_DIFF ? `${text.slice(0, MAX_SCRIPT_DIFF)}...` : text}`
  }
  const result = { ...(a ? { before: shown(from, a, ending?.before) } : {}), ...(b ? { after: shown(to, b, ending?.after) } : {}) }
  return { ...result, cut }
}

const short = (value: Json | undefined): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null)
  return text.length > MAX_DIFF_VALUE ? `${text.slice(0, MAX_DIFF_VALUE)}...` : text
}

/**
 * Differences between two configurations, as a bounded list for review. Both sides go
 * through writableBody and comparableSnapshot, so server-managed fields never show up.
 */
export function diffConfigurations(type: IntuneType, before: Item | null, after: Item | null): { entries: DiffEntry[]; truncated: boolean } {
  const left = before ? keyed(comparableSnapshot(writableBody(type, before))) : null
  const right = after ? keyed(comparableSnapshot(writableBody(type, after))) : null
  const entries: DiffEntry[] = []
  let truncated = false
  const push = (entry: DiffEntry) => {
    if (entries.length >= MAX_DIFF_ENTRIES) truncated = true
    else entries.push(entry)
  }
  // Each entry keeps the Settings Catalog definition it sits in, and an added or removed object
  // keeps its setting values, both taken before values are shortened.
  const definitionOf = (value: Json | undefined): string | undefined => value && typeof value === "object" && !Array.isArray(value) && typeof (value as Item).settingDefinitionId === "string" ? (value as Item).settingDefinitionId as string : undefined
  let budget = MAX_DIFF_SETTING_LEAVES
  const leavesOf = (value: Json | undefined): { leaves: SettingLeaf[]; total: number } => {
    if (!value || typeof value !== "object") return { leaves: [], total: 0 }
    const found = settingValues(value, Math.min(MAX_SETTING_LEAVES, budget))
    budget -= found.leaves.length
    return found
  }
  const sideOf = (side: "before" | "after", found: { leaves: SettingLeaf[]; total: number }) => found.total ? { [`${side}Settings`]: found.leaves, [`${side}SettingsTotal`]: found.total } : {}
  const walk = (a: Json | undefined, b: Json | undefined, path: string, definition: string | undefined): void => {
    if (canonicalJson(a ?? null) === canonicalJson(b ?? null)) return
    if (/^(?:detection|remediation)?scriptContent$/i.test(path)) {
      const script = scriptDifference(a, b)
      if (script) {
        const { cut, ...text } = script
        push({ path, change: text.before === undefined ? "added" : text.after === undefined ? "removed" : "changed", ...text })
        if (cut) truncated = true
        return
      }
      // What cannot be shown as text is never the whole change. An empty second script is no script.
      if (a || b) truncated = true
    }
    const objectA = a && typeof a === "object" && !Array.isArray(a)
    const objectB = b && typeof b === "object" && !Array.isArray(b)
    const inside = definitionOf(b) ?? definitionOf(a) ?? definition
    if (objectA && objectB) {
      const keys = [...new Set([...Object.keys(a as Item), ...Object.keys(b as Item)])].sort()
      for (const key of keys) walk((a as Item)[key], (b as Item)[key], path ? `${path}.${key}` : key, inside)
      return
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      a.forEach((entry, index) => walk(entry, b[index], `${path}[${index}]`, inside))
      return
    }
    const where = { path: path || "(object)", ...(inside ? { definitionId: inside } : {}) }
    const token = (side: "before" | "after", value: Json | undefined) => typeof value === "string" && value.length > MAX_DIFF_VALUE ? { [`${side}Token`]: value.slice(0, MAX_DIFF_TOKEN) } : {}
    const before = leavesOf(a)
    const after = leavesOf(b)
    if (a === undefined || a === null) push({ ...where, change: "added", after: short(b), ...sideOf("after", after), ...token("after", b) })
    else if (b === undefined || b === null) push({ ...where, change: "removed", before: short(a), ...sideOf("before", before), ...token("before", a) })
    else push({ ...where, change: "changed", before: short(a), after: short(b), ...sideOf("before", before), ...sideOf("after", after), ...token("before", a), ...token("after", b) })
  }
  // A new script or feature update is reviewed property by property, so its script is there to read.
  const created = !left && right && READ_IN_FULL.has(type.folder)
  walk(created ? {} : left ?? undefined, right ?? undefined, "", undefined)
  return { entries, truncated }
}

/**
 * Whether `actual` holds everything `expected` asks for. Graph adds null members and
 * server fields on read, so a member missing on one side and null on the other is equal.
 */
export function containsExpected(expected: Json | undefined, actual: Json | undefined): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined || (Array.isArray(actual) && actual.length === 0)
  if (Array.isArray(expected) && expected.length === 0) return actual === null || actual === undefined || (Array.isArray(actual) && actual.length === 0)
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length && expected.every((entry, index) => containsExpected(entry, actual[index]))
  if (typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false
    if (keyedSettings.has(expected) && Object.keys(actual).length !== Object.keys(expected).length) return false
    return Object.entries(expected).every(([key, value]) => containsExpected(value, actual[key]))
  }
  return expected === actual
}

/** Whether the live object matches the proposed configuration (assignments compared separately). */
export function matchesProposed(type: IntuneType, proposed: Item, live: Item): boolean {
  // An incomplete answer proves nothing about what was written.
  if (incompleteReason(type.folder, "", live)) return false
  return containsExpected(keyed(comparableSnapshot(writableBody(type, proposed))), keyed(comparableSnapshot(writableBody(type, live))))
}

/** Intune returns "no filter" of a remediation as an all-zero ID, whatever was sent (lab, 2026-12-23). */
const EMPTY_FILTER = "00000000-0000-0000-0000-000000000000"
function withoutEmptyFilter(assignment: Item): Item {
  const target = assignment.target as Item | null | undefined
  return target?.deviceAndAppManagementAssignmentFilterId === EMPTY_FILTER ? { ...assignment, target: { ...target, deviceAndAppManagementAssignmentFilterId: null } } : assignment
}

/** Assignment targets only, comparable across reads (IDs Intune assigns are dropped). */
export function assignmentTargets(assignments: Json | undefined): Item[] {
  return (Array.isArray(assignments) ? (assignments as Item[]) : [])
    .filter((assignment) => typeof assignment.source !== "string" || assignment.source === "direct")
    .map((assignment) => withoutEmptyFilter(cleanAssignment(assignment)))
    .map((assignment) => comparableSnapshot(assignment) as Item)
    .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)))
}

/** Whether the live assignments are exactly the reviewed ones. */
export function sameAssignments(expected: Item[], actual: Json | undefined): boolean {
  const wanted = assignmentTargets(expected)
  const live = assignmentTargets(actual)
  if (wanted.length !== live.length) return false
  const remaining = [...live]
  return wanted.every((entry) => {
    const index = remaining.findIndex((candidate) => containsExpected(entry, candidate))
    if (index < 0) return false
    remaining.splice(index, 1)
    return true
  })
}

// ---------------------------------------------------------------------------------------------
// Validation and explanation

/** Why an operation is not supported, or undefined. */
export function unsupportedReason(folder: string, action: OperationAction): string | undefined {
  const type = typeForFolder(folder)
  if (!type) return `${folder} is not an Intune type TenuVault knows.`
  // The type's own restore capability comes first: listing a folder below never makes it writable.
  const blocked = writeBlocker(type, action)
  if (blocked) return blocked
  const actions = SUPPORTED_OPERATIONS[type.folder]
  if (!actions) return `Change sets do not support ${type.label} yet. Supported: ${Object.keys(SUPPORTED_OPERATIONS).map((folder) => typeForFolder(folder)?.label ?? folder).join(", ")}.`
  if (!actions.includes(action)) return `Change sets do not support ${action} for ${type.label}.`
  return undefined
}

/** What cannot be undone for one operation, in plain language. */
export function irreversibleSteps(operation: Pick<ChangeOperation, "action" | "name" | "setsAssignments">): string[] {
  const notes: string[] = []
  if (operation.action === "delete") notes.push(`Deleting "${operation.name}" is irreversible. A rollback recreates it with a new ID and without assignments; references to the old ID and its reporting history are lost.`)
  if (operation.action === "update") notes.push(`Devices that already received the new settings of "${operation.name}" are not guaranteed to return to the previous values when the captured configuration is written back.`)
  if (operation.action === "create") notes.push(`A rollback deletes "${operation.name}" again; anything added to it after creation is lost.`)
  if (operation.setsAssignments) notes.push(`Assignments of "${operation.name}" change which devices and users receive it as soon as Intune processes the write.`)
  return notes
}

/** Recovery areas no change set covers; shown before every confirmation. */
export const UNSUPPORTED_RECOVERY = [
  "There is no atomic tenant transaction: operations are written one by one and a failure leaves earlier operations in place.",
  "Device-side state, reporting history and per-device results are not captured and cannot be restored.",
  "Objects recreated by a rollback get new IDs and are recreated without assignments.",
  "Values Intune masks (secrets) are not stored; objects that contain them cannot be written back from the capture.",
]

/** The change set status after an apply attempt, from its per-operation results. */
export function statusFromResults(results: OperationResult[]): ChangeSetStatus {
  if (results.length && results.every((result) => result.status === "verified")) return "applied"
  if (results.some((result) => result.status === "uncertain" || result.status === "writing")) return "uncertain"
  if (results.some((result) => result.status === "verified" || result.partial)) return "partial"
  return "failed"
}

/** One plain sentence for the listed record. */
export function resultSummary(results: OperationResult[]): string {
  const count = (status: OperationStatus) => results.filter((result) => result.status === status).length
  const parts = [`${count("verified")} verified`, `${count("failed")} failed`, ...(count("approval") ? [`${count("approval")} approval blocked`] : []), `${count("uncertain") + count("writing")} uncertain`, `${count("pending")} not attempted`]
  return `${parts.join(", ")} of ${results.length} operation${results.length === 1 ? "" : "s"}.`
}

export function emptyResult(): OperationResult {
  return { status: "pending", objectId: null, message: null, readBack: null, attempts: 0, at: null }
}
