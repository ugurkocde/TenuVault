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
  /** The address to paste, as a pattern. */
  urlHint: string
  urlPlaceholder: string
  /**
   * The header that carries the secret. Null for a generic webhook (the admin names it) and
   * for Sumo Logic, where the address itself is the credential.
   */
  headerName: string | null
  /** Whether the admin may rename the header. */
  headerEditable: boolean
  /** Put in front of the stored secret when it is sent, so the admin pastes the bare token. */
  secretPrefix: string
  /** Label of the secret field. */
  secretLabel: string
  /** One line under the secret field, when the preset needs one. */
  secretHelp?: string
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
    urlHint: "Any public https address that accepts a POST.",
    urlPlaceholder: "https://example.com/hooks/tenuvault",
    headerName: null,
    headerEditable: true,
    secretPrefix: "",
    secretLabel: "Secret value",
    usesSecret: true,
    formats: [...WEBHOOK_FORMATS],
  },
  "splunk-raw": {
    id: "splunk-raw",
    label: "Splunk HEC (raw)",
    description: "HTTP Event Collector, raw endpoint. Paste the bare HEC token.",
    urlHint: "https://<host>:8088/services/collector/raw, or on Splunk Cloud https://http-inputs-<stack>.splunkcloud.com/services/collector/raw. With a JSON format, add ?sourcetype=_json so Splunk extracts the fields. Turn indexer acknowledgment off for this token.",
    urlPlaceholder: "https://splunk.example.com:8088/services/collector/raw",
    headerName: "Authorization",
    headerEditable: false,
    secretPrefix: "Splunk ",
    secretLabel: "HEC token",
    secretHelp: "Paste the token alone. TenuVault sends it as \"Splunk <token>\".",
    usesSecret: true,
    formats: ["flat-json", "cef", "envelope-v1"],
  },
  datadog: {
    id: "datadog",
    label: "Datadog",
    description: "Logs intake API v2, one log per event, source tenuvault.",
    urlHint: "https://http-intake.logs.<site>/api/v2/logs, where <site> is your Datadog site, for example datadoghq.com, us3.datadoghq.com or datadoghq.eu.",
    urlPlaceholder: "https://http-intake.logs.datadoghq.com/api/v2/logs",
    headerName: "DD-API-KEY",
    headerEditable: false,
    secretPrefix: "",
    secretLabel: "API key",
    usesSecret: true,
    formats: ["flat-json"],
  },
  sumo: {
    id: "sumo",
    label: "Sumo Logic",
    description: "HTTP Logs and Metrics Source. The address is the credential.",
    urlHint: "The address of an HTTP Logs and Metrics Source. Anyone with this address can send data to it: treat it like a password.",
    urlPlaceholder: "https://endpoint1.collection.sumologic.com/receiver/v1/http/...",
    headerName: null,
    headerEditable: false,
    secretPrefix: "",
    secretLabel: "Secret value",
    usesSecret: false,
    formats: ["flat-json", "cef", "envelope-v1"],
  },
  "elastic-agent": {
    id: "elastic-agent",
    label: "Elastic Agent",
    description: "Custom HTTP Endpoint Logs integration with a secret header.",
    urlHint: "The public https address in front of the Elastic Agent that runs the Custom HTTP Endpoint Logs integration, including its URL path.",
    urlPlaceholder: "https://elastic-agent.example.com/tenuvault",
    headerName: "X-Elastic-Secret",
    headerEditable: true,
    secretPrefix: "",
    secretLabel: "Secret value",
    secretHelp: "Enter the same header name and value in the integration's secret settings.",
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

/** The value a secret header carries: the preset's scheme, then the stored secret. */
export function secretHeaderValue(preset: WebhookPreset, secret: string): string {
  const prefix = WEBHOOK_PRESET_INFO[preset].secretPrefix
  return prefix && !secret.startsWith(prefix) ? `${prefix}${secret}` : secret
}

export const WEBHOOK_FORMAT_INFO: Record<WebhookFormat, { label: string; description: string }> = {
  "envelope-v1": { label: "Standard JSON", description: "The full TenuVault event with nested details and items, schema tenuvault.notification/v1." },
  "flat-json": { label: "Flat JSON", description: "One flat object per event, easy to index: no nested lists, details as detail_ fields." },
  cef: { label: "CEF", description: "One ArcSight Common Event Format line, for SIEMs that parse CEF." },
}
