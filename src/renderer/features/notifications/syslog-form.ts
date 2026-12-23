import { isChangeEventType } from "../../../shared/notifications/alerts"
import { MASS_CHANGE_EVENT } from "../../../shared/notifications/mass-change"
import { uiKnown, uiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { classifyAddress, isAppName, isLocalName, parseSyslogHost, SYSLOG_DEFAULT_APP_NAME, SYSLOG_DEFAULT_FACILITY, SYSLOG_DEFAULT_PORT, type SyslogFormat } from "../../../shared/notifications/syslog"
import type { NotificationRule, PublicChannel, SyslogChannelBody } from "./api"

/** The syslog part of the channel dialog, as typed. */
export interface SyslogFormState {
  host: string
  port: string
  format: SyslogFormat
  facility: number
  appName: string
  allowPrivate: boolean
  /** New CA certificates being pasted or loaded; empty keeps the stored ones. */
  caPem: string
  clearCa: boolean
}

export type SyslogField = "host" | "port" | "appName" | "caPem" | "allowPrivate"

export function initialSyslogForm(channel?: PublicChannel): SyslogFormState {
  const stored = channel?.syslog
  return {
    host: stored?.host ?? "",
    port: String(stored?.port ?? SYSLOG_DEFAULT_PORT),
    format: stored?.format ?? "cef",
    facility: stored?.facility ?? SYSLOG_DEFAULT_FACILITY,
    appName: stored?.appName ?? SYSLOG_DEFAULT_APP_NAME,
    allowPrivate: stored?.allowPrivate ?? false,
    caPem: "",
    clearCa: false,
  }
}

/**
 * What can be said about the form before it is sent. The main process checks again and also
 * resolves host names, which only it can do: a name that resolves to a private address comes
 * back as a 409 and lands on the allowPrivate field.
 */
export function syslogFormIssues(state: SyslogFormState): Partial<Record<SyslogField, string>> {
  const issues: Partial<Record<SyslogField, string>> = {}
  if (state.host.trim()) {
    const host = parseSyslogHost(state.host)
    if (!host.ok) issues.host = host.error
    else if (host.ip) {
      const verdict = classifyAddress(host.host)
      if (verdict.kind === "refused") issues.host = verdict.reason
      else if (verdict.kind === "private" && !state.allowPrivate) issues.allowPrivate = uiText("notifications.hostIsOnLabelTurn", { host: host.host, label: uiKnown(verdict.label) })
    } else if (isLocalName(host.host) && !state.allowPrivate) {
      issues.allowPrivate = uiText("notifications.hostIsThisComputerTurn", { host: host.host })
    }
  }
  const port = Number(state.port)
  if (!/^\d+$/.test(state.port.trim()) || port < 1 || port > 65535) issues.port = uiText("notifications.enterAPortFrom1")
  if (state.appName.trim() && !isAppName(state.appName.trim())) issues.appName = uiText("notifications.use1To48Plain")
  if (state.caPem.trim()) {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(state.caPem)) issues.caPem = uiText("notifications.thisContainsAPrivateKey")
    else if (!state.caPem.includes("-----BEGIN CERTIFICATE-----")) issues.caPem = uiText("notifications.pasteTheCaCertificateIn")
  }
  return issues
}

/** The request fields: everything on add, only what changed on edit. */
export function syslogRequest(state: SyslogFormState, channel?: PublicChannel): SyslogChannelBody {
  const next: SyslogChannelBody = {
    host: state.host.trim(),
    port: Number(state.port),
    format: state.format,
    facility: state.facility,
    appName: state.appName.trim() || SYSLOG_DEFAULT_APP_NAME,
    allowPrivate: state.allowPrivate,
  }
  if (state.caPem.trim()) next.caPem = state.caPem
  const stored = channel?.syslog
  if (!stored) return next
  const changed: SyslogChannelBody = {}
  if (next.host !== stored.host) changed.host = next.host
  if (next.port !== stored.port) changed.port = next.port
  if (next.format !== stored.format) changed.format = next.format
  if (next.facility !== stored.facility) changed.facility = next.facility
  if (next.appName !== stored.appName) changed.appName = next.appName
  if (next.allowPrivate !== stored.allowPrivate) changed.allowPrivate = next.allowPrivate
  if (next.caPem) changed.caPem = next.caPem
  else if (state.clearCa) changed.clearCa = true
  return changed
}

/** Form state, field issues and the last error the main process returned, by field where it has one. */
export function useSyslogForm(channel?: PublicChannel) {
  const [state, setState] = useState<SyslogFormState>(() => initialSyslogForm(channel))
  const [serverError, setServerError] = useState<{ field: SyslogField | null; message: string } | null>(null)
  const issues = syslogFormIssues(state)
  if (serverError?.field && !issues[serverError.field]) issues[serverError.field] = serverError.message
  return {
    state,
    issues,
    /** A server error that belongs to no field, shown above the buttons. */
    formError: serverError && !serverError.field ? serverError.message : null,
    valid: Boolean(state.host.trim()) && Object.keys(syslogFormIssues(state)).length === 0,
    update: (patch: Partial<SyslogFormState>) => {
      setState((current) => ({ ...current, ...patch }))
      setServerError(null)
    },
    request: () => syslogRequest(state, channel),
    /** Places a failed save: 409 is the private address confirmation, anything else is shown on the form. */
    fail: (error: unknown) => {
      const status = (error as { status?: number } | null)?.status
      const message = error instanceof Error ? error.message : uiText("notifications.theChannelCouldNotBe")
      setServerError({ field: status === 409 ? "allowPrivate" : /certificate|PEM|private key/i.test(message) ? "caPem" : /\bport\b/i.test(message) ? "port" : /app name/i.test(message) ? "appName" : status === 400 && /host|resolve|address|IPv4|IPv6/i.test(message) ? "host" : null, message })
    },
  }
}

export type SyslogForm = ReturnType<typeof useSyslogForm>

/**
 * Syslog channels only send while this computer runs TenuVault. An alert that uses one says so,
 * so it never looks like it fires while the computer is off.
 * Once the Azure watcher owns the change alerts, this computer no longer watches for them.
 */
export function syslogNoteFor(rule: Pick<NotificationRule, "channelIds"> & Partial<Pick<NotificationRule, "eventTypes">>, channels: Array<Pick<PublicChannel, "id" | "kind" | "enabled">>, externalWatcher = false): string | null {
  const used = channels.filter((channel) => channel.enabled && rule.channelIds.includes(channel.id))
  if (!used.some((channel) => channel.kind === "syslog")) return null
  if (externalWatcher && rule.eventTypes?.some((type) => type === MASS_CHANGE_EVENT || isChangeEventType(type))) return uiText("notifications.theAzureWatcherWatchesThese")
  return used.every((channel) => channel.kind === "syslog" || channel.kind === "local")
    ? uiText("notifications.thisAlertSendsOnlyTo")
    : uiText("notifications.thisAlertAlsoSendsTo")
}
