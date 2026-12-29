import { setTimeout as delay } from "node:timers/promises"
import type { ManagedChannel, ChannelStatus } from "../../shared/managed-access"
import { backupEvent, buildEnvelope, credentialExpiringEvent, type NotificationEnvelope } from "../../shared/notifications/envelope"
import { channelFormat, fitsHeader, isReservedHeader } from "../../shared/notifications/webhook-presets"
import { teamsWorkflowsPayload } from "../../shared/notifications/render"
import { retryable, validateHeader, validateWebhookUrl } from "../features/health-review/rules"
import { webhookRequest } from "../features/notifications/service"
import type { ChannelRecord } from "../features/notifications/model"
import type { KeyValueStore } from "../storage/secure-store"
import { ServiceError } from "./access"

function checked(input: ManagedChannel[]): ManagedChannel[] {
  if (!Array.isArray(input) || input.length > 10) throw new ServiceError("channel")
  return input.map(({ kind, url, headerName, headerValue, signRequests = false }) => {
    const target = typeof url === "string" && validateWebhookUrl(url)
    if (!target || !target.ok || !["teams", "webhook"].includes(kind) || typeof signRequests !== "boolean" ||
      (headerName !== undefined && typeof headerName !== "string") || (headerValue !== undefined && typeof headerValue !== "string") ||
      (kind === "teams" && (headerName || headerValue || signRequests)) || isReservedHeader(headerName ?? null) ||
      (signRequests ? !headerValue || headerName || headerValue.length > 2000 :
        !validateHeader(headerName ?? null, headerValue ?? null).ok || (headerValue && !fitsHeader(headerValue)))) throw new ServiceError("channel")
    return { kind, url: target.url, headerName, headerValue, signRequests }
  })
}

export function serviceNotifications(store: KeyValueStore, tenantId: string, version: string, shutdown: AbortSignal) {
  const channels = (): ManagedChannel[] => checked(JSON.parse(store.get("notifications") ?? "[]"))
  let generation = new AbortController()
  type Pending = { target: number; event: NotificationEnvelope; attempts: number }
  let pending: Pending[] = []
  const key = "notifications.pending"
  const persist = () => store.set(key, JSON.stringify(pending))
  async function deliver(item: Pending, signal: AbortSignal) {
    const { event } = item
    const channel = channels()[item.target]
    if (!channel) return
    const record: ChannelRecord = { ...channel, title: "", enabled: true, summary: "", status: "enabled", recipients: [],
      headerName: channel.headerName ?? null, headerValue: channel.headerValue ?? null, signRequests: !!channel.signRequests,
      lastDelivery: null, deliveries: [] }
    while (item.attempts < 3 && !signal.aborted) {
      const attempt = item.attempts
      if (attempt) await delay(attempt * 2000, undefined, { signal })
      item.attempts++
      persist()
      const request = channel.kind === "teams" ? { body: JSON.stringify(teamsWorkflowsPayload(event)), headers: { "content-type": "application/json" } }
        : webhookRequest(record, event, { ...channelFormat(record), deviceVersion: version, actor: false,
          host: null, headerName: record.headerName, signed: record.signRequests }, Math.floor(Date.now() / 1000))
      try {
        const response = await fetch(channel.url, { ...request, method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })
        void response.body?.cancel().catch(() => undefined)
        if (!retryable(response.status)) return
      } catch { /* Retry without recording endpoint or response data. */ }
    }
  }

  function schedule(item: Pending) {
    const signal = AbortSignal.any([shutdown, generation.signal])
    void deliver(item, signal).then(() => {
      if (signal.aborted) return
      pending = pending.filter(row => row !== item)
      persist()
    }).catch(() => undefined)
  }
  try {
    pending = JSON.parse(store.get(key) ?? "[]").slice(0, 100)
    pending.forEach(schedule)
  } catch { pending = [] }

  function send(build: () => NotificationEnvelope | null) {
    try {
      const targets = channels()
      if (!targets.length || shutdown.aborted || pending.length + targets.length > 100) return
      const event = build()
      if (!event || store.get("alert." + event.type) === event.eventId) return
      const added = targets.map((_, target) => ({ event, target, attempts: 0 }))
      pending.push(...added)
      persist()
      store.set("alert." + event.type, event.eventId)
      added.forEach(schedule)
    } catch { /* Notifications never change the backup outcome. */ }
  }

  return {
    save(input: ManagedChannel[]) {
      const value = JSON.stringify(checked(input))
      // Drop the previous generation before replacing addresses, even across a crash.
      store.delete(key)
      pending = []
      store.set("notifications", value)
      generation.abort()
      generation = new AbortController()
    },
    status(): ChannelStatus[] {
      return channels().map(channel => ({ kind: channel.kind, host: new URL(channel.url).host,
        hasSecret: !!channel.headerValue, signed: !!channel.signRequests }))
    },
    backup(status: string, occurredAt: string, backupFolder?: string) {
      send(() => backupEvent({ tenantId, source: "desktop", occurredAt, backupFolder, trigger: "Windows service",
        status: status === "Completed" ? "Success" : status === "Partial" ? "CompletedWithWarnings" : "Failed" }))
    },
    copyFailed() {
      send(() => buildEnvelope({ tenantId, source: "desktop", occurredAt: new Date().toISOString(), type: "health.finding",
        severity: "warning", naturalKey: "service-copy-" + new Date().toISOString().slice(0, 10), title: "Secondary copy failed",
        summary: "Check secondary copies in the Windows Backup Service." }))
    },
    certificate(notAfter: string, renewalPending: boolean) {
      send(() => credentialExpiringEvent({ tenantId, source: "desktop", occurredAt: new Date().toISOString(), notAfter,
        daysLeft: Math.ceil((Date.parse(notAfter) - Date.now()) / 86400000), renewalPending }))
    },
  }
}
