import type { ExpiringCredential } from "../intune/expiring"
import { comparisonReadDetails, type ComparisonCoverageNotice } from "../intune/backup-read-coverage"

/**
 * The one notification event model shared by the desktop app and the Azure watcher
 * runbook. Producers build envelopes; channels only render them. The PowerShell watcher
 * implements the same builders and the same canonical JSON, proven by shared fixtures.
 *
 * Payload allowlist: an envelope carries names, object ids, counts, statuses, timestamps,
 * the names of changed settings and, when the admin opted in, actor UPNs. It never carries
 * policy content, audit request bodies, setting values, tokens or credentials.
 */

export const NOTIFICATION_SCHEMA = "tenuvault.notification/v1"

export type NotificationSeverity = "info" | "warning" | "critical"

/** Severity rank for rule matching: a rule fires at or above its minimum. */
export const SEVERITY_RANK: Record<NotificationSeverity, number> = { info: 0, warning: 1, critical: 2 }

export const NOTIFICATION_EVENT_TYPES = [
  "backup.failed",
  "backup.warning",
  "backup.succeeded",
  "backup.missed",
  "restore.completed",
  "restore.partial",
  "restore.failed",
  "drift.detected",
  "health.finding",
  "intune.change",
  "intune.massChange",
  "entra.change",
  "credential.expiring",
  "watcher.stale",
  "test",
] as const

export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number]

/** The actor shown for a change whose audit event names nobody. The Azure watcher uses the same text. */
export const UNKNOWN_ACTOR = "unknown app"

export interface NotificationItem {
  title: string
  detail?: string
  actor?: string
  at?: string
  /** On change lines: the same change as fields, for webhook receivers and alert conditions. */
  change?: NotificationItemChange
}

/** One audited change as structured fields. Names only: never a setting value. */
export interface NotificationItemChange {
  auditId: string
  changeType: string
  category: string
  resourceId?: string
  resourceName?: string
  resourceType?: string
  /** Changes this line stands for when repeated edits were collapsed into it. */
  count?: number
  /** Names of the settings an update changed. */
  settings?: string[]
  /** Changed settings beyond the names listed. */
  settingsMore?: number
}

export interface NotificationEnvelope {
  schema: typeof NOTIFICATION_SCHEMA
  eventId: string
  type: NotificationEventType
  severity: NotificationSeverity
  tenant: { id: string; name?: string }
  occurredAt: string
  title: string
  summary: string
  details: Array<{ label: string; value: string }>
  items: NotificationItem[]
  moreCount: number
  source: "desktop" | "azure-watcher"
  test?: boolean
}

const MAX_TITLE = 200
const MAX_SUMMARY = 1000
const MAX_DETAIL_VALUE = 500
const MAX_DETAILS = 20
const MAX_ITEMS = 20
const MAX_ITEM_TEXT = 300
const MAX_ITEM_SETTINGS = 15

function clean(value: string, max: number): string {
  // Control characters are stripped on purpose: rendered fields come from tenant data.
  // oxlint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
}

export interface EnvelopeInput {
  type: NotificationEventType
  severity: NotificationSeverity
  tenantId: string
  tenantName?: string | null
  occurredAt: string
  naturalKey: string
  title: string
  summary: string
  details?: Array<{ label: string; value: string }>
  items?: NotificationItem[]
  moreCount?: number
  source: "desktop" | "azure-watcher"
  test?: boolean
}

/** Builds one envelope with bounded, cleaned fields and a deterministic id. */
export function buildEnvelope(input: EnvelopeInput): NotificationEnvelope {
  const items = (input.items ?? []).slice(0, MAX_ITEMS).map((item) => ({
    title: clean(item.title, MAX_ITEM_TEXT),
    ...(item.detail ? { detail: clean(item.detail, MAX_ITEM_TEXT) } : {}),
    ...(item.actor ? { actor: clean(item.actor, 200) } : {}),
    ...(item.at ? { at: item.at } : {}),
    ...(item.change ? { change: cleanChange(item.change) } : {}),
  }))
  const envelope: NotificationEnvelope = {
    schema: NOTIFICATION_SCHEMA,
    eventId: eventId(input.tenantId, input.type, input.naturalKey),
    type: input.type,
    severity: input.severity,
    tenant: { id: input.tenantId.toLowerCase(), ...(input.tenantName ? { name: clean(input.tenantName, 200) } : {}) },
    occurredAt: input.occurredAt,
    title: clean(input.title, MAX_TITLE),
    summary: clean(input.summary, MAX_SUMMARY),
    details: (input.details ?? []).slice(0, MAX_DETAILS).map((entry) => ({ label: clean(entry.label, 80), value: clean(entry.value, MAX_DETAIL_VALUE) })),
    items,
    moreCount: Math.max(0, Math.floor(input.moreCount ?? 0)),
    source: input.source,
    ...(input.test ? { test: true } : {}),
  }
  return envelope
}

function cleanChange(change: NotificationItemChange): NotificationItemChange {
  const settings = (change.settings ?? []).slice(0, MAX_ITEM_SETTINGS).map((name) => clean(name, 120)).filter(Boolean)
  const more = Math.max(0, Math.floor(change.settingsMore ?? 0)) + Math.max(0, (change.settings ?? []).length - MAX_ITEM_SETTINGS)
  return {
    auditId: clean(change.auditId, 200),
    changeType: clean(change.changeType, 40),
    category: clean(change.category, 120),
    ...(change.resourceId ? { resourceId: clean(change.resourceId, 200) } : {}),
    ...(change.resourceName ? { resourceName: clean(change.resourceName, 200) } : {}),
    ...(change.resourceType ? { resourceType: clean(change.resourceType, 200) } : {}),
    ...(change.count && change.count > 1 ? { count: Math.floor(change.count) } : {}),
    ...(settings.length ? { settings } : {}),
    ...(more > 0 ? { settingsMore: more } : {}),
  }
}

/** The deterministic delivery identity: SHA-256 of tenant, type and natural key. */
export function eventId(tenantId: string, type: string, naturalKey: string): string {
  return sha256Hex(`${tenantId.toLowerCase()}|${type}|${naturalKey}`)
}

/** Canonical JSON: object keys sorted recursively, no whitespace. Same bytes in both runtimes. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

export interface BackupEventInput {
  tenantId: string
  tenantName?: string | null
  status: "Success" | "CompletedWithWarnings" | "Failed"
  coverage?: "complete" | "incomplete"
  /** The backup folder, when the run got far enough to claim one. */
  backupFolder?: string | null
  profile?: string
  /**
   * The delivery identity of this outcome. Defaults to the folder. Scheduled runs pass their
   * slot, so the up to three attempts of one failing slot send one alert, not three.
   */
  naturalKey?: string | null
  occurredAt: string
  totalPolicies?: number | null
  failures?: number | null
  failedTypes?: string[]
  trigger?: string | null
  message?: string | null
  source: "desktop" | "azure-watcher"
}

export function backupEvent(input: BackupEventInput): NotificationEnvelope {
  const type: NotificationEventType = input.status === "Failed" ? "backup.failed" : input.status === "CompletedWithWarnings" ? "backup.warning" : "backup.succeeded"
  const incomplete = input.coverage === "incomplete" && type !== "backup.failed"
  const details: Array<{ label: string; value: string }> = [
    ...(input.backupFolder ? [{ label: "Backup", value: input.backupFolder }] : []),
    ...(input.profile ? [{ label: "Backup profile", value: input.profile }] : []),
    incomplete ? { label: "Run status", value: "Finished" } : { label: "Result", value: input.status },
  ]
  if (incomplete) details.push({ label: "Coverage", value: "Incomplete" })
  if (input.totalPolicies !== null && input.totalPolicies !== undefined) details.push({ label: "Policies saved", value: String(input.totalPolicies) })
  if (input.failures) details.push({ label: "Item failures", value: String(input.failures) })
  if (input.failedTypes?.length) details.push({ label: "Failed types", value: input.failedTypes.slice(0, 10).join(", ") })
  if (input.trigger) details.push({ label: "Trigger", value: input.trigger })
  const tenantLabel = input.tenantName ?? "your tenant"
  return buildEnvelope({
    type,
    severity: type === "backup.failed" ? "critical" : type === "backup.warning" ? "warning" : "info",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: input.naturalKey || input.backupFolder || `${input.trigger ?? "backup"}:${input.occurredAt}`,
    title: type === "backup.failed" ? `Backup failed: ${tenantLabel}` : incomplete ? `Backup finished with incomplete coverage: ${tenantLabel}` : type === "backup.warning" ? `Backup completed with warnings: ${tenantLabel}` : `Backup succeeded: ${tenantLabel}`,
    summary: input.message || (incomplete ? "Open TenuVault to see which types could not be read in full." : type === "backup.succeeded" ? "The backup completed successfully." : "Open TenuVault to see what could not be saved."),
    details,
    source: input.source,
  })
}

export function missedBackupEvent(input: { tenantId: string; tenantName?: string | null; occurredAt: string; lastBackupAt: string | null; thresholdHours: number; source: "desktop" | "azure-watcher" }): NotificationEnvelope {
  const tenantLabel = input.tenantName ?? "your tenant"
  return buildEnvelope({
    type: "backup.missed",
    severity: "critical",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: `missed:${input.lastBackupAt ?? "none"}:${input.thresholdHours}`,
    title: `No recent backup: ${tenantLabel}`,
    summary: input.lastBackupAt ? `The newest backup is from ${input.lastBackupAt}, older than the ${input.thresholdHours} hour threshold.` : `No backup was found within the ${input.thresholdHours} hour threshold.`,
    details: [
      { label: "Newest backup", value: input.lastBackupAt ?? "none found" },
      { label: "Threshold (hours)", value: String(input.thresholdHours) },
    ],
    source: input.source,
  })
}

export interface DriftEventInput extends ComparisonCoverageNotice {
  tenantId: string
  tenantName?: string | null
  occurredAt: string
  jobId: string
  added: number
  modified: number
  deleted: number
  items?: NotificationItem[]
  source: "desktop" | "azure-watcher"
}

export function driftEvent(input: DriftEventInput): NotificationEnvelope {
  const total = input.added + input.modified + input.deleted
  const tenantLabel = input.tenantName ?? "your tenant"
  const coverage = comparisonReadDetails(input)
  return buildEnvelope({
    type: "drift.detected",
    severity: input.deleted > 0 || coverage.length ? "warning" : "info",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: input.jobId,
    title: total === 0 && coverage.length ? `Incomplete drift comparison: ${tenantLabel}` : `Drift detected: ${tenantLabel}`,
    summary: `${total} ${total === 1 ? "change" : "changes"} between the compared backups (${input.added} added, ${input.modified} modified, ${input.deleted} deleted).`,
    details: [
      { label: "Added", value: String(input.added) },
      { label: "Modified", value: String(input.modified) },
      { label: "Deleted", value: String(input.deleted) },
      ...coverage,
    ],
    items: input.items,
    moreCount: Math.max(0, total - (input.items?.length ?? 0)),
    source: input.source,
  })
}

export interface RestoreEventInput {
  tenantId: string
  tenantName?: string | null
  status: "Completed" | "PartiallyCompleted" | "Failed"
  jobId: string
  occurredAt: string
  restored?: number | null
  failed?: number | null
  partial?: number | null
  message?: string | null
  source: "desktop" | "azure-watcher"
}

export function restoreEvent(input: RestoreEventInput): NotificationEnvelope {
  const type: NotificationEventType = input.status === "Failed" ? "restore.failed" : input.status === "PartiallyCompleted" ? "restore.partial" : "restore.completed"
  const tenantLabel = input.tenantName ?? "your tenant"
  const details: Array<{ label: string; value: string }> = [{ label: "Result", value: input.status }]
  if (input.restored !== null && input.restored !== undefined) details.push({ label: "Restored", value: String(input.restored) })
  if (input.partial) details.push({ label: "Partial", value: String(input.partial) })
  if (input.failed) details.push({ label: "Failed", value: String(input.failed) })
  return buildEnvelope({
    type,
    severity: type === "restore.failed" ? "critical" : type === "restore.partial" ? "warning" : "info",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: input.jobId,
    title: type === "restore.failed" ? `Restore failed: ${tenantLabel}` : type === "restore.partial" ? `Restore partially completed: ${tenantLabel}` : `Restore completed: ${tenantLabel}`,
    summary: input.message || "Open TenuVault for the restore details.",
    details,
    source: input.source,
  })
}

/** How close a certificate is to its expiry: each band alerts once per certificate. */
export type ExpiryBand = "30" | "7" | "expired"

export function expiryBand(daysLeft: number): ExpiryBand | null {
  if (daysLeft <= 0) return "expired"
  if (daysLeft <= 7) return "7"
  if (daysLeft <= 30) return "30"
  return null
}

export interface CredentialExpiringInput {
  tenantId: string
  tenantName?: string | null
  occurredAt: string
  /** Expiry of the certificate in use; with the band, the delivery identity. */
  notAfter: string
  daysLeft: number
  renewalPending: boolean
  source: "desktop" | "azure-watcher"
}

/** The Backup Reader certificate is near or past its expiry. Null outside the 30 day window. */
export function credentialExpiringEvent(input: CredentialExpiringInput): NotificationEnvelope | null {
  const band = expiryBand(input.daysLeft)
  if (!band) return null
  const tenantLabel = input.tenantName ?? "your tenant"
  const expired = band === "expired"
  const when = expired ? "has expired" : `expires in ${input.daysLeft} ${input.daysLeft === 1 ? "day" : "days"}`
  const next = input.renewalPending
    ? "A renewal certificate is waiting: upload it with the setup script, then verify it in Settings > Background backups."
    : "Renew it in Settings > Background backups so scheduled backups keep running without an admin sign-in."
  return buildEnvelope({
    type: "credential.expiring",
    severity: band === "30" ? "warning" : "critical",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: `reader:${input.notAfter}:${band}`,
    title: `Backup Reader certificate ${when}: ${tenantLabel}`,
    summary: expired ? `Scheduled backups use an admin sign-in again until the certificate is renewed. ${next}` : next,
    details: [
      { label: "Expires", value: input.notAfter },
      { label: "Renewal waiting", value: input.renewalPending ? "Yes" : "No" },
    ],
    source: input.source,
  })
}

export interface TenantCredentialExpiringInput {
  tenantId: string
  tenantName?: string | null
  occurredAt: string
  credential: ExpiringCredential
  daysLeft: number
  source: "desktop" | "azure-watcher"
}

const TENANT_CREDENTIALS: Record<ExpiringCredential["folder"], {
  label: string
  namedSubject: boolean
  detailLabel: string
  renew: string
  expired: string
}> = {
  ApplePushCertificate: {
    label: "Apple MDM push certificate",
    namedSubject: false,
    detailLabel: "Certificate",
    renew: "Renew it in the Intune admin center under Devices > Enrollment > Apple > Apple MDM Push certificate, signed in to Apple with the same Apple ID that created it.",
    expired: "Apple devices no longer check in with Intune. A certificate from another Apple ID means enrolling every Apple device again.",
  },
  VppTokens: {
    label: "Apple VPP token",
    namedSubject: true,
    detailLabel: "Token",
    renew: "Download a new token from Apple Business Manager and upload it in the Intune admin center under Tenant administration > Connectors and tokens > Apple VPP tokens.",
    expired: "Apps bought with this token no longer get licenses or updates until a renewed token is uploaded.",
  },
  CloudPkiAuthorities: {
    label: "Cloud PKI certification authority",
    namedSubject: true,
    detailLabel: "Certification authority",
    renew: "Review the authority and its certificate profiles in Intune under Tenant administration > Cloud PKI.",
    expired: "Certificates that depend on this authority may no longer be trusted.",
  },
  IosProvisioningProfiles: {
    label: "iOS app provisioning profile",
    namedSubject: true,
    detailLabel: "Profile",
    renew: "Upload a renewed profile in the Intune admin center under Apps > iOS app provisioning profiles.",
    expired: "Apps signed with this profile no longer open on devices until a renewed profile is uploaded.",
  },
}

/**
 * A credential the tenant depends on is near or past its expiry, as the latest backup recorded it.
 * One alert per credential, expiry date and band, so renewing it (a new date) starts over. Null outside the
 * 30 day window. Names and dates only: never the Apple ID or the credential.
 */
export function tenantCredentialExpiringEvent(input: TenantCredentialExpiringInput): NotificationEnvelope | null {
  const band = expiryBand(input.daysLeft)
  if (!band) return null
  const kind = TENANT_CREDENTIALS[input.credential.folder]
  const tenantLabel = input.tenantName ?? "your tenant"
  const expired = band === "expired"
  const when = expired ? "has expired" : `expires in ${input.daysLeft} ${input.daysLeft === 1 ? "day" : "days"}`
  const subject = kind.namedSubject ? `${kind.label} ${input.credential.name}` : kind.label
  return buildEnvelope({
    type: "credential.expiring",
    severity: band === "30" ? "warning" : "critical",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: `${input.credential.folder}:${input.credential.id}:${input.credential.expiresAt}:${band}`,
    title: `${subject} ${when}: ${tenantLabel}`,
    summary: expired ? `${kind.expired} ${kind.renew}` : kind.renew,
    details: [
      { label: "Expires", value: input.credential.expiresAt },
      { label: kind.detailLabel, value: input.credential.name },
    ],
    source: input.source,
  })
}

export interface WatcherStaleInput {
  tenantId: string
  tenantName?: string | null
  occurredAt: string
  /** The watcher's last recorded run, or null when no heartbeat exists. */
  lastRunAt: string | null
  thresholdHours: number
  lastError?: string | null
  source: "desktop" | "azure-watcher"
}

/** The Azure watcher has not run within the threshold. One alert per stale period. */
export function watcherStaleEvent(input: WatcherStaleInput): NotificationEnvelope {
  const tenantLabel = input.tenantName ?? "your tenant"
  const details = [
    { label: "Last run", value: input.lastRunAt ?? "never recorded" },
    { label: "Threshold (hours)", value: String(input.thresholdHours) },
  ]
  if (input.lastError) details.push({ label: "Last reported error", value: input.lastError })
  return buildEnvelope({
    type: "watcher.stale",
    severity: "critical",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: `stale:${input.lastRunAt ?? "none"}`,
    title: `Azure watcher is not running: ${tenantLabel}`,
    summary: input.lastRunAt
      ? `The Azure watcher last ran at ${input.lastRunAt}, more than ${input.thresholdHours} hours ago. Alerts while this computer is off are not being sent. Open the Automation account's job history to see why.`
      : "No Azure watcher heartbeat was found in the backup storage account. Alerts while this computer is off are not being sent. Check that the watcher is set up and its schedule is enabled.",
    details,
    source: input.source,
  })
}

/** A scheduled backup slot passed while TenuVault was not running; it is caught up now. */
export function lateBackupEvent(input: { tenantId: string; tenantName?: string | null; occurredAt: string; slot: string; skipReason?: string; source: "desktop" | "azure-watcher" }): NotificationEnvelope {
  const tenantLabel = input.tenantName ?? "your tenant"
  return buildEnvelope({
    type: "backup.missed",
    severity: "warning",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: `missed:slot:${input.slot}`,
    title: input.skipReason ? `Scheduled backup skipped: ${tenantLabel}` : `Scheduled backup missed its time: ${tenantLabel}`,
    summary: input.skipReason ?? "TenuVault was not running when this backup was due, so it runs now. A separate alert follows if it fails. For backups while this computer is off, use cloud backups.",
    details: [{ label: "Scheduled for", value: input.slot }],
    source: input.source,
  })
}

export function testEvent(input: { tenantId: string; tenantName?: string | null; occurredAt: string; channelTitle: string; source: "desktop" | "azure-watcher" }): NotificationEnvelope {
  return buildEnvelope({
    type: "test",
    severity: "info",
    tenantId: input.tenantId,
    tenantName: input.tenantName,
    occurredAt: input.occurredAt,
    naturalKey: `test:${input.occurredAt}:${input.channelTitle}`,
    title: "TenuVault test notification",
    summary: `This is a test of the "${input.channelTitle}" notification channel. No backup or policy needs attention.`,
    details: [{ label: "Channel", value: input.channelTitle }],
    source: input.source,
    test: true,
  })
}

/**
 * SHA-256 in pure TypeScript so the shared module stays free of platform imports.
 * Input is encoded as UTF-8. Verified against published test vectors in the test suite.
 */
export function sha256Hex(input: string): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const bytes = new TextEncoder().encode(input)
  const bitLength = bytes.length * 8
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6)
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 4, bitLength >>> 0)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 2 ** 32))
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  const W = new Uint32Array(64)
  for (let block = 0; block < paddedLength; block += 64) {
    for (let t = 0; t < 16; t++) W[t] = view.getUint32(block + t * 4)
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(W[t - 15]!, 7) ^ rotr(W[t - 15]!, 18) ^ (W[t - 15]! >>> 3)
      const s1 = rotr(W[t - 2]!, 17) ^ rotr(W[t - 2]!, 19) ^ (W[t - 2]! >>> 10)
      W[t] = (W[t - 16]! + s0 + W[t - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = H as [number, number, number, number, number, number, number, number]
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + K[t]! + W[t]!) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + temp1) >>> 0
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }
    H[0] = (H[0]! + a) >>> 0; H[1] = (H[1]! + b) >>> 0; H[2] = (H[2]! + c) >>> 0; H[3] = (H[3]! + d) >>> 0
    H[4] = (H[4]! + e) >>> 0; H[5] = (H[5]! + f) >>> 0; H[6] = (H[6]! + g) >>> 0; H[7] = (H[7]! + h) >>> 0
  }
  return H.map((word) => word.toString(16).padStart(8, "0")).join("")
}
