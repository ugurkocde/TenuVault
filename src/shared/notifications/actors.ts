import type { NotificationEnvelope } from "./envelope"

export type ChannelKind = "local" | "webhook" | "teams" | "email" | "syslog"

/** Older channels inherit a saved tenant preference. New channels store their own choice. */
export function resolveIncludeActor(channel: { kind: ChannelKind; includeActor?: boolean }, legacyPreference?: boolean): boolean {
  return channel.includeActor ?? legacyPreference ?? (channel.kind !== "webhook" && channel.kind !== "syslog")
}

/** Remove audit attribution without changing the original event shared by other channels. */
export function redactAuditActor(envelope: NotificationEnvelope): NotificationEnvelope {
  if (envelope.type !== "intune.change" && envelope.type !== "intune.massChange" && envelope.type !== "entra.change") return envelope
  const by = envelope.details.find(({ label }) => label === "By")
  let summary = envelope.summary
  if (by) {
    const attribution = ` by ${by.value}.`
    // A stored summary or detail may have hit its length limit. Fall back to the title
    // when the literal attribution may be incomplete.
    summary = summary.length >= 1000 || by.value.length >= 500 || !summary.includes(attribution)
      ? envelope.title
      : summary.replaceAll(attribution, ".")
  }
  return {
    ...envelope,
    summary,
    details: envelope.details.filter(({ label }) => label !== "By"),
    items: envelope.items.map(({ actor: _actor, ...item }) => item),
  }
}
