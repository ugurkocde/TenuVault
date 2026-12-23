import { isWebhookFormat, WEBHOOK_FORMATS, type WebhookFormat } from "./formats"

/**
 * Webhook presets: what a channel needs to post straight into a log platform. A preset only
 * fills in the header name, the body format and a hint for the address. It never holds a
 * secret: the token or key is entered by the admin and stored on the channel like any
 * webhook secret.
 */

export const WEBHOOK_PRESETS = ["generic", "splunk-raw", "datadog", "sumo", "elastic-agent"] as const
export type WebhookPreset = (typeof WEBHOOK_PRESETS)[number]

export function isWebhookPreset(value: unknown): value is WebhookPreset {
  return typeof value === "string" && (WEBHOOK_PRESETS as readonly string[]).includes(value)
}

export interface WebhookPresetInfo {
  id: WebhookPreset
  label: string
  /** One line under the picker. */
  description: string
  /** The address to paste. */
  hint: string
  urlPlaceholder: string
  /**
   * The header that carries the secret. Null for a generic webhook (the admin names it) and
   * for Sumo Logic, where the address itself is the credential.
   */
  headerName: string | null
  /** Whether the admin may rename the header. */
  headerEditable: boolean
  /** The authorization scheme in front of the stored secret, so the admin pastes the bare token. */
  scheme?: string
  /** The secret field: its label and, when the preset needs one, a line under it. */
  secret: { label: string; help?: string }
  /** Whether the preset takes a secret at all. */
  usesSecret: boolean
  /** Body formats the destination accepts, the first is the default. */
  formats: WebhookFormat[]
}

export const WEBHOOK_PRESET_INFO: Record<WebhookPreset, WebhookPresetInfo> = {
  generic: {
    id: "generic",
    label: "Generic webhook",
    description: "Any https endpoint, with an optional secret header or HMAC signing.",
    hint: "Any public https address that accepts a POST.",
    urlPlaceholder: "https://example.com/hooks/tenuvault",
    headerName: null,
    headerEditable: true,
    secret: { label: "Secret value" },
    usesSecret: true,
    formats: [...WEBHOOK_FORMATS],
  },
  "splunk-raw": {
    id: "splunk-raw",
    label: "Splunk HEC (raw)",
    description: "HTTP Event Collector, raw endpoint. Paste the bare HEC token.",
    hint: "The address of your collector with the path /services/collector/raw. Name a source type that reads the body format in the address, as the SIEM page of the documentation shows. Turn indexer acknowledgment off for this token.",
    urlPlaceholder: "https://splunk.example.com:8088/services/collector/raw",
    headerName: "Authorization",
    headerEditable: false,
    scheme: "Splunk",
    secret: { label: "HEC token", help: "Paste the token alone. TenuVault adds the word Splunk in front of it." },
    usesSecret: true,
    formats: ["flat-json", "cef", "envelope-v1"],
  },
  datadog: {
    id: "datadog",
    label: "Datadog",
    description: "Logs intake API v2, one log per event, source tenuvault.",
    hint: "The logs intake address of your Datadog site, for example datadoghq.com, us3.datadoghq.com or datadoghq.eu.",
    urlPlaceholder: "https://http-intake.logs.datadoghq.com/api/v2/logs",
    headerName: "DD-API-KEY",
    headerEditable: false,
    secret: { label: "API key" },
    usesSecret: true,
    formats: ["flat-json"],
  },
  sumo: {
    id: "sumo",
    label: "Sumo Logic",
    description: "HTTP Logs and Metrics Source. The address is the credential.",
    hint: "The presigned URL of an HTTP Logs and Metrics Source. Anyone with this address can send data to it: treat it like a password.",
    urlPlaceholder: "https://endpoint1.collection.sumologic.com/receiver/v1/http/...",
    headerName: null,
    headerEditable: false,
    secret: { label: "Secret value" },
    usesSecret: false,
    formats: ["flat-json", "cef", "envelope-v1"],
  },
  "elastic-agent": {
    id: "elastic-agent",
    label: "Elastic Agent",
    description: "Custom HTTP Endpoint Logs integration with a secret header.",
    hint: "The https address of the Elastic Agent that runs the Custom HTTP Endpoint Logs integration, with port and URL path.",
    urlPlaceholder: "https://elastic-agent.example.com/tenuvault",
    headerName: "X-Elastic-Secret",
    headerEditable: true,
    secret: { label: "Secret value", help: "Enter the same header name and value in the integration's secret settings." },
    usesSecret: true,
    formats: ["flat-json", "envelope-v1"],
  },
}

/** A stored channel's format and preset, with defaults for channels saved before presets existed. */
export function channelFormat(channel: { format?: unknown; preset?: unknown }): { format: WebhookFormat; preset: WebhookPreset } {
  const preset = isWebhookPreset(channel.preset) ? channel.preset : "generic"
  const allowed = WEBHOOK_PRESET_INFO[preset].formats
  const format = isWebhookFormat(channel.format) && allowed.includes(channel.format) ? channel.format : preset === "generic" ? "envelope-v1" : allowed[0]!
  return { format, preset }
}

const FORBIDDEN_HEADERS = new Set(["host", "content-length", "content-type", "connection", "transfer-encoding", "cookie", "origin", "referer", "user-agent", "te", "upgrade", "expect"])

export function isAllowedWebhookHeaderName(name: string): boolean {
  return /^[A-Za-z0-9-]{1,64}$/.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase())
}

/** Headers TenuVault keeps for itself (event id, signature, Splunk's channel) or that Windows PowerShell cannot set. The watcher refuses them for a secret. */
export function isReservedHeader(name: string | null | undefined): boolean {
  return /^(x-tenuvault-.*|x-splunk-request-channel|accept|date|if-modified-since|range|proxy-connection)$/i.test(name ?? "")
}

/** Whether a secret can be sent in a header everywhere: the Azure watcher takes printable ASCII only. */
export function fitsHeader(secret: string): boolean {
  return /^[\x20-\x7e]*$/.test(secret)
}

export const RESERVED_HEADER_MESSAGE = "The webhook channel sends its secret in a header name that TenuVault or HTTP itself uses, so the watcher refuses it. Give that header another name in the channel and in the receiving system, then continue."

/** The value a secret header carries: the preset's scheme, then the stored secret. */
export function secretHeaderValue(preset: WebhookPreset, secret: string): string {
  const { scheme } = WEBHOOK_PRESET_INFO[preset]
  return scheme && !secret.startsWith(`${scheme} `) ? `${scheme} ${secret}` : secret
}

export const WEBHOOK_FORMAT_INFO: Record<WebhookFormat, { label: string; description: string }> = {
  "envelope-v1": { label: "Standard JSON", description: "The full TenuVault event with nested details and items, schema tenuvault.notification/v1." },
  "flat-json": { label: "Flat JSON", description: "One flat object per event, easy to index: no nested lists, details as detail_ fields." },
  cef: { label: "CEF", description: "One ArcSight Common Event Format line, for SIEMs that parse CEF." },
}
