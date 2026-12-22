import { canonicalJson, UNKNOWN_ACTOR, type NotificationEnvelope, type NotificationItem, type NotificationSeverity } from "./envelope"

/**
 * Webhook body formats for SIEM destinations. Pure functions over one envelope, shared by the
 * desktop delivery, the Deliveries view and (by port) the Azure watcher runbook, which builds
 * the identical bytes, proven by the shared fixture test/fixtures/notifications/formats.json.
 *
 * Every format carries only what the envelope already carries (see the allowlist in
 * envelope.ts): names, ids, counts, statuses, timestamps, changed setting names and opted-in
 * actor UPNs. No format adds data.
 *
 * - "envelope-v1": the canonical envelope JSON, unchanged. The default and the bytes existing
 *   channels have always sent.
 * - "flat-json": one flat object per event, see toFlatJson.
 * - "cef": one ArcSight CEF version 0 line, see toCef.
 */

export const WEBHOOK_FORMATS = ["envelope-v1", "flat-json", "cef"] as const
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number]

export function isWebhookFormat(value: unknown): value is WebhookFormat {
  return typeof value === "string" && (WEBHOOK_FORMATS as readonly string[]).includes(value)
}

/** Schema id of the flat JSON body, versioned on its own because its shape differs from the envelope. */
export const FLAT_SCHEMA = "tenuvault.notification.flat/v1"

/** The longest items summary string, in UTF-16 code units, in flat JSON. */
export const MAX_FLAT_ITEMS_TEXT = 2000
/** The longest detail key suffix after "detail_". */
const MAX_SLUG = 40

/**
 * The flat JSON object. Keys (all always present unless noted):
 *
 * | key          | value                                                            |
 * |--------------|------------------------------------------------------------------|
 * | schema       | "tenuvault.notification.flat/v1"                                 |
 * | eventId      | the envelope eventId, the dedupe key                             |
 * | eventType    | the envelope type, for example "backup.failed"                   |
 * | severity     | "info", "warning" or "critical"                                  |
 * | tenantId     | the tenant id, lower case                                        |
 * | tenantName   | the tenant name, or null when unknown                            |
 * | occurredAt   | ISO 8601 UTC with milliseconds                                   |
 * | title        | the event title                                                  |
 * | summary      | the event summary                                                |
 * | source       | "desktop" or "azure-watcher"                                     |
 * | test         | true for test sends, else false                                  |
 * | itemCount    | how many items the event lists                                   |
 * | moreCount    | how many further items were not listed                           |
 * | items        | the listed items as one bounded string, "; " separated           |
 * | detail_<key> | one key per detail line: the label in lower case, non letters    |
 * |              | and digits as "_", at most 40 characters, "_2" and up on repeats |
 */
export type FlatEvent = Record<string, string | number | boolean | null>

/** ISO 8601 UTC with milliseconds, or the value as given when it does not parse. */
export function isoTime(value: string): string {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString()
}

/** The label as a key suffix: lower case, every run of other characters as "_". */
export function detailSlug(label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, MAX_SLUG).replace(/_+$/g, "")
  return slug || "value"
}

/** Cuts a string to at most max UTF-16 code units without splitting a surrogate pair. */
export function cutText(value: string, max: number): string {
  if (value.length <= max) return value
  if (max <= 0) return ""
  let cut = value.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

/** One item as one line: title, then detail after a colon, then the actor in brackets. */
export function itemLine(item: NotificationItem): string {
  return `${item.title}${item.detail ? `: ${item.detail}` : ""}${item.actor ? ` (by ${item.actor})` : ""}`
}

/**
 * The listed items as one string of at most max code units: whole lines separated by "; ",
 * then "(+N more)" for the items left out, including the envelope's moreCount. A first line
 * that alone is too long is cut.
 */
export function itemsText(items: NotificationItem[], moreCount: number, max: number): string {
  const lines = items.map(itemLine)
  const total = lines.length + Math.max(0, moreCount)
  let text = ""
  let kept = 0
  for (const line of lines) {
    const next = kept === 0 ? line : `${text}; ${line}`
    const rest = total - kept - 1
    const suffix = rest > 0 ? ` (+${rest} more)` : ""
    if (next.length + suffix.length > max) break
    text = next
    kept++
  }
  const rest = total - kept
  if (kept === 0 && lines.length > 0) {
    const suffix = rest - 1 > 0 ? ` (+${rest - 1} more)` : ""
    return `${cutText(lines[0]!, Math.max(0, max - suffix.length))}${suffix}`
  }
  if (rest <= 0) return text
  const suffix = `(+${rest} more)`
  return text ? `${text} ${suffix}` : suffix
}

/** Whether itemsText leaves out or cuts one of the given items, not counting those the envelope already left out. */
export function itemsShortened(items: NotificationItem[], moreCount: number, max: number): boolean {
  return !itemsText(items, moreCount, max).startsWith(items.map(itemLine).join("; "))
}

/** One flat object per event. Nested envelope parts become prefixed keys and one items string. */
export function toFlatJson(envelope: NotificationEnvelope): FlatEvent {
  const flat: FlatEvent = {
    schema: FLAT_SCHEMA,
    eventId: envelope.eventId,
    eventType: envelope.type,
    severity: envelope.severity,
    tenantId: envelope.tenant.id,
    tenantName: envelope.tenant.name || null,
    occurredAt: isoTime(envelope.occurredAt),
    title: envelope.title,
    summary: envelope.summary,
    source: envelope.source,
    test: envelope.test === true,
    itemCount: envelope.items.length,
    moreCount: envelope.moreCount,
    items: itemsText(envelope.items, envelope.moreCount, MAX_FLAT_ITEMS_TEXT),
  }
  const used = new Set<string>()
  for (const detail of envelope.details) {
    const base = `detail_${detailSlug(detail.label)}`
    let key = base
    for (let n = 2; used.has(key); n++) key = `${base}_${n}`
    used.add(key)
    flat[key] = detail.value
  }
  return flat
}

/** Flat JSON as sent: canonical JSON, so both runtimes send the same bytes. */
export function flatJsonBody(envelope: NotificationEnvelope): string {
  return canonicalJson(toFlatJson(envelope))
}

/**
 * The Datadog log for an event: the flat object plus the reserved attributes the logs intake
 * reads (ddsource, service, ddtags, message). Tags carry only the tenant id and event type,
 * both already in the allowlist. The flat severity field also feeds Datadog's default status
 * remapper, which reads an attribute named severity.
 */
export function toDatadogLog(envelope: NotificationEnvelope): FlatEvent {
  // Datadog reserves an attribute named source for the technology a log comes from.
  const { source, ...flat } = toFlatJson(envelope)
  return {
    ...flat,
    eventSource: source!,
    ddsource: "tenuvault",
    service: "tenuvault",
    ddtags: `tenant_id:${envelope.tenant.id},event_type:${envelope.type}`,
    message: envelope.title,
  }
}

/** The Datadog v2 logs intake body: a JSON array holding the one log. */
export function datadogBody(envelope: NotificationEnvelope): string {
  return `[${canonicalJson(toDatadogLog(envelope))}]`
}

// ---------------------------------------------------------------------------
// CEF
// ---------------------------------------------------------------------------

export const CEF_VENDOR = "UgurLabs"
export const CEF_PRODUCT = "TenuVault"

/**
 * CEF severity per envelope severity: info 3 (Low), warning 6 (Medium), critical 9
 * (Very-High). CEF allows 0 to 10 or Unknown, Low, Medium, High, Very-High, where 0 to 3 is
 * Low, 4 to 6 Medium, 7 to 8 High and 9 to 10 Very-High.
 */
export const CEF_SEVERITY: Record<NotificationSeverity, number> = { info: 3, warning: 6, critical: 9 }

/**
 * Default cap of one CEF line in UTF-8 bytes. It matches the default QRadar payload limit of
 * 4,096 bytes, so a line at the cap still arrives whole there. A transport that adds its own
 * header in front of the line (syslog) needs a lower cap to stay within that limit.
 */
export const CEF_DEFAULT_MAX_BYTES = 4096
/** The cap a caller may choose is clamped to this range. */
export const CEF_MIN_MAX_BYTES = 1024
export const CEF_MAX_MAX_BYTES = 8000

/*
 * Escaping, from "Common Event Format: Event Interoperability Standard" (ArcSight, 2006 to
 * 2007), section "character encoding", and later revisions of "Implementing ArcSight CEF"
 * (rev 25 to 27, OpenText / Micro Focus):
 * - The entire message has to be UTF-8 encoded.
 * - A pipe in a header (prefix) field is escaped as \|. Pipes in the extension need no escaping.
 * - A backslash is escaped as \\. The 2007 text required this in the prefix only; later
 *   revisions require it in the header and the extension, which also keeps \= unambiguous.
 * - An equal sign in an extension value is escaped as \=. Equal signs in the header need none.
 * - Newlines are allowed only in extension values, encoded as \n or \r. Header fields here
 *   turn line breaks and other control characters into spaces.
 * The 2007 text was read in full; the later revisions were seen only as published excerpts,
 * because the vendor documentation host refuses automated reads.
 */

/** Removes control characters other than line breaks, which each escaper handles itself. */
function stripControls(value: string): string {
  // oxlint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/g, " ")
}

export function escapeCefHeader(value: string): string {
  return stripControls(value).replace(/\r\n|\r|\n/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
}

export function escapeCefValue(value: string): string {
  return stripControls(value).replace(/\\/g, "\\\\").replace(/=/g, "\\=").replace(/\r\n|\n/g, "\\n").replace(/\r/g, "\\r")
}

export interface CefOptions {
  /** The Device Version header field: the app version, or the runbook version in the watcher. */
  deviceVersion: string
  /** UTF-8 byte cap of the whole line. Clamped to 1024 to 8000; default 4096. */
  maxBytes?: number
}

export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

/** Details as one string: "Label: value" pairs separated by "; ". */
function detailsText(details: Array<{ label: string; value: string }>): string {
  return details.map((detail) => `${detail.label}: ${detail.value}`).join("; ")
}

interface CefParts {
  title: string
  summary: string
  details: number
  items: number
  truncated: boolean
}

function cefLine(envelope: NotificationEnvelope, deviceVersion: string, parts: CefParts): string {
  const header = ["CEF:0", CEF_VENDOR, CEF_PRODUCT, deviceVersion, envelope.type, parts.title].map((field, index) => (index === 0 ? field : escapeCefHeader(field))).join("|")
  const extension: Array<[string, string]> = []
  const rt = Date.parse(envelope.occurredAt)
  if (!Number.isNaN(rt)) extension.push(["rt", String(rt)])
  extension.push(["externalId", envelope.eventId])
  extension.push(["cat", envelope.type.split(".")[0] ?? envelope.type])
  extension.push(["msg", parts.summary])
  const count = envelope.items.length + envelope.moreCount
  if (count > 0) extension.push(["cnt", String(count)])
  extension.push(["cs1Label", "Tenant ID"], ["cs1", envelope.tenant.id])
  if (envelope.tenant.name) extension.push(["cs2Label", "Tenant name"], ["cs2", envelope.tenant.name])
  extension.push(["cs3Label", "Source"], ["cs3", envelope.source])
  const details = envelope.details.slice(0, parts.details)
  if (details.length) extension.push(["cs4Label", "Details"], ["cs4", detailsText(details)])
  const omittedItems = envelope.items.length - parts.items
  if (envelope.items.length) extension.push(["cs5Label", "Items"], ["cs5", itemsText(envelope.items.slice(0, parts.items), envelope.moreCount + omittedItems, MAX_FLAT_ITEMS_TEXT)])
  const truncated = parts.truncated || itemsShortened(envelope.items, envelope.moreCount, MAX_FLAT_ITEMS_TEXT)
  const flags = [...(envelope.test ? ["test"] : []), ...(truncated ? ["truncated"] : [])]
  if (flags.length) extension.push(["cs6Label", "Flags"], ["cs6", flags.join(",")])
  return `${header}|${CEF_SEVERITY[envelope.severity]}|${extension.map(([key, value]) => `${key}=${escapeCefValue(value)}`).join(" ")}`
}

/** The value cut to keep code units, with "..." appended when anything was cut. */
function cutWithEllipsis(value: string, keep: number): string {
  return keep >= value.length ? value : `${cutText(value, keep)}...`
}

/**
 * The longest cut of one field that lets the line fit, found by binary search over the code
 * units kept. Empty when even an empty field does not fit.
 */
function fitField(value: string, fits: (candidate: string) => boolean): string {
  if (fits(value)) return value
  let low = 0
  let high = value.length - 1
  let best = -1
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (fits(cutWithEllipsis(value, mid))) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best < 0 ? "" : cutWithEllipsis(value, best)
}

/**
 * One CEF line for the event. When the line is longer than the cap, it shrinks in this order
 * until it fits: items from the end (counted in "+N more"), then details from the end, then
 * the summary (msg), then the title, each cut with "...". Values are cut before escaping, so
 * an escape sequence is never split, and cs6 carries the flag "truncated".
 */
export function toCef(envelope: NotificationEnvelope, options: CefOptions): string {
  const maxBytes = Math.min(CEF_MAX_MAX_BYTES, Math.max(CEF_MIN_MAX_BYTES, Math.floor(options.maxBytes ?? CEF_DEFAULT_MAX_BYTES)))
  const parts: CefParts = { title: envelope.title, summary: envelope.summary, details: envelope.details.length, items: envelope.items.length, truncated: false }
  const fits = () => utf8Length(cefLine(envelope, options.deviceVersion, parts)) <= maxBytes
  if (fits()) return cefLine(envelope, options.deviceVersion, parts)
  parts.truncated = true
  while (!fits() && parts.items > 0) parts.items--
  while (!fits() && parts.details > 0) parts.details--
  if (!fits()) {
    const summary = parts.summary
    parts.summary = fitField(summary, (candidate) => utf8Length(cefLine(envelope, options.deviceVersion, { ...parts, summary: candidate })) <= maxBytes)
  }
  if (!fits()) {
    const title = parts.title
    parts.title = fitField(title, (candidate) => utf8Length(cefLine(envelope, options.deviceVersion, { ...parts, title: candidate })) <= maxBytes)
  }
  return cefLine(envelope, options.deviceVersion, parts)
}

// ---------------------------------------------------------------------------
// LEEF
// ---------------------------------------------------------------------------

/*
 * LEEF (Log Event Extended Format) for QRadar, from IBM's LEEF Format Guide, read 2026-11-30:
 * https://www.ibm.com/docs/SS42VS_DSM/com.ibm.dsm.doc/c_LEEF_Format_Guide_LEEFeventcomps.html
 * with its pages on predefined attributes, custom keys, date formats and best practices.
 * - LEEF 1.0 header: LEEF:1.0|Vendor|Product|Version|EventID| then key=value attributes, each
 *   separated by a horizontal tab.
 * - LEEF 2.0 header: LEEF:2.0|Vendor|Product|Version|EventID|DelimiterCharacter| where the
 *   delimiter is one character or its hex value (x5E or 0x5E). Here: the caret, IBM's example.
 * - "LEEF events must use UTF-8 character encoding." EventID is at most 255 characters.
 * - devTime needs devTimeFormat (Java SimpleDateFormat) unless it is a 10 or 13 digit epoch.
 *   Here devTimeFormat is IBM's own example pattern "MMM dd yyyy HH:mm:ss.SSS z" in GMT.
 * - sev is 1 (lowest) to 10 (highest). cat extends the EventID. usrName is the user name.
 *   msg, title and the other keys below are custom keys, which IBM allows (single words, letters
 *   and digits, no predefined name reused, each key once).
 * - IBM gives no escaping rule for the header or for values. Its best practices say to avoid
 *   tab, pipe and caret in keys and values, so they are replaced instead of escaped: a pipe
 *   becomes a broken bar (U+00A6), the delimiter and line breaks become spaces. An equal sign
 *   in a value stays as it is: IBM names no rule for it, and the key ends at the first one.
 * - identSrc (an IP address tied to a user identity) is never sent: events carry no addresses.
 */

export const LEEF_VERSIONS = ["1.0", "2.0"] as const
export type LeefVersion = (typeof LEEF_VERSIONS)[number]

/** LEEF sev per envelope severity, on IBM's 1 to 10 scale: the same steps as CEF. */
export const LEEF_SEVERITY: Record<NotificationSeverity, number> = { info: 3, warning: 6, critical: 9 }

/** The LEEF 2.0 attribute delimiter. LEEF 1.0 always uses a tab. */
export const LEEF2_DELIMITER = "^"

export const LEEF_DEFAULT_MAX_BYTES = 4096
export const LEEF_MIN_MAX_BYTES = 1024
export const LEEF_MAX_MAX_BYTES = 8000

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** devTime in the pattern "MMM dd yyyy HH:mm:ss.SSS z", in GMT; null for a time that does not parse. */
export function leefTime(value: string): string | null {
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return null
  const date = new Date(parsed)
  const two = (n: number) => String(n).padStart(2, "0")
  return `${MONTHS[date.getUTCMonth()]} ${two(date.getUTCDate())} ${date.getUTCFullYear()} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}.${String(date.getUTCMilliseconds()).padStart(3, "0")} GMT`
}

/** A header field: no pipe, no control characters. */
export function escapeLeefHeader(value: string): string {
  return stripControls(value).replace(/[\r\n]+/g, " ").replace(/\|/g, "\u00a6")
}

/** An attribute value: no delimiter, pipe or line break. */
export function escapeLeefValue(value: string, delimiter: string): string {
  return stripControls(value).replace(/[\r\n\t]+/g, " ").split(delimiter).join(" ").replace(/\|/g, "\u00a6")
}

export interface LeefOptions {
  version: LeefVersion
  /** The Version header field: the app version, or the runbook version in the watcher. */
  deviceVersion: string
  /** UTF-8 byte cap of the whole event. Clamped to 1024 to 8000; default 4096. */
  maxBytes?: number
}

/** The actor of the event when every listed item names the same one, else null. A change without one has no name to match. Actors are in an envelope only when the admin opted in. */
function singleActor(items: NotificationItem[]): string | null {
  const actors = new Set(items.map((item) => item.actor).filter((actor): actor is string => Boolean(actor)))
  return actors.size === 1 && !actors.has(UNKNOWN_ACTOR) && items.every((item) => item.actor) ? [...actors][0]! : null
}

function leefLine(envelope: NotificationEnvelope, options: LeefOptions, parts: CefParts): string {
  const delimiter = options.version === "2.0" ? LEEF2_DELIMITER : "\t"
  const header = ["LEEF:" + options.version, CEF_VENDOR, CEF_PRODUCT, options.deviceVersion, cutText(envelope.type, 255)].map((field, index) => (index === 0 ? field : escapeLeefHeader(field)))
  if (options.version === "2.0") header.push(LEEF2_DELIMITER)
  const attributes: Array<[string, string]> = []
  const time = leefTime(envelope.occurredAt)
  if (time) attributes.push(["devTime", time], ["devTimeFormat", "MMM dd yyyy HH:mm:ss.SSS z"])
  attributes.push(["sev", String(LEEF_SEVERITY[envelope.severity])])
  attributes.push(["cat", envelope.type.split(".")[0] ?? envelope.type])
  // With changes that are not listed, nobody can be named for the whole event.
  const actor = envelope.moreCount > 0 ? null : singleActor(envelope.items)
  if (actor) attributes.push(["usrName", cutText(actor, 255)])
  attributes.push(["title", parts.title], ["msg", parts.summary], ["eventId", envelope.eventId], ["tenantId", envelope.tenant.id])
  if (envelope.tenant.name) attributes.push(["tenantName", envelope.tenant.name])
  attributes.push(["source", envelope.source])
  const count = envelope.items.length + envelope.moreCount
  if (count > 0) attributes.push(["count", String(count)])
  const details = envelope.details.slice(0, parts.details)
  if (details.length) attributes.push(["details", detailsText(details)])
  const omittedItems = envelope.items.length - parts.items
  if (envelope.items.length) attributes.push(["items", itemsText(envelope.items.slice(0, parts.items), envelope.moreCount + omittedItems, MAX_FLAT_ITEMS_TEXT)])
  if (envelope.test) attributes.push(["test", "true"])
  if (parts.truncated || itemsShortened(envelope.items, envelope.moreCount, MAX_FLAT_ITEMS_TEXT)) attributes.push(["truncated", "true"])
  return `${header.join("|")}|${attributes.map(([key, value]) => `${key}=${escapeLeefValue(value, delimiter)}`).join(delimiter)}`
}

/**
 * One LEEF event (1.0 or 2.0) for the envelope. Longer than the cap, it shrinks in the same
 * order as toCef: items from the end, then details, then msg, then title, each cut with "...",
 * and the attribute truncated=true is added.
 */
export function toLeef(envelope: NotificationEnvelope, options: LeefOptions): string {
  const maxBytes = Math.min(LEEF_MAX_MAX_BYTES, Math.max(LEEF_MIN_MAX_BYTES, Math.floor(options.maxBytes ?? LEEF_DEFAULT_MAX_BYTES)))
  const parts: CefParts = { title: envelope.title, summary: envelope.summary, details: envelope.details.length, items: envelope.items.length, truncated: false }
  const fits = (candidate: CefParts = parts) => utf8Length(leefLine(envelope, options, candidate)) <= maxBytes
  if (fits()) return leefLine(envelope, options, parts)
  parts.truncated = true
  while (!fits() && parts.items > 0) parts.items--
  while (!fits() && parts.details > 0) parts.details--
  if (!fits()) parts.summary = fitField(parts.summary, (candidate) => fits({ ...parts, summary: candidate }))
  if (!fits()) parts.title = fitField(parts.title, (candidate) => fits({ ...parts, title: candidate }))
  return leefLine(envelope, options, parts)
}

// ---------------------------------------------------------------------------
// One body per format
// ---------------------------------------------------------------------------

export interface WebhookBody {
  body: string
  contentType: string
}

export interface WebhookBodyOptions {
  format: WebhookFormat
  /** Datadog wraps flat JSON in its log array with reserved attributes. */
  datadog?: boolean
  deviceVersion: string
  cefMaxBytes?: number
}

/** The exact body and content type a webhook sends for one event. */
export function webhookBody(envelope: NotificationEnvelope, options: WebhookBodyOptions): WebhookBody {
  if (options.format === "cef") return { body: toCef(envelope, { deviceVersion: options.deviceVersion, maxBytes: options.cefMaxBytes }), contentType: "text/plain; charset=utf-8" }
  if (options.format === "flat-json") return { body: options.datadog ? datadogBody(envelope) : flatJsonBody(envelope), contentType: "application/json" }
  return { body: canonicalJson(envelope), contentType: "application/json" }
}
