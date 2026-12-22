import type { HostedSettingsDocument, HostedSettingsErrorKind, ScheduleOwner } from "../../shared/hosted-settings"
import { isGuid } from "../../shared/security"
import { networkFailure } from "../api/network-error"

export type HostedSettingsIdentity = ({ idToken: string } | { publicClientProof: string }) & {
  tenantIdHash?: string
  installId: string
  os: string
  appVersion: string
}

export class HostedSettingsError extends Error {
  constructor(readonly kind: HostedSettingsErrorKind, message: string) {
    super(message)
  }
}

export const signInError = () => new HostedSettingsError("sign-in", "Sign in to this tenant again to sync settings.")
export const invalidSettings = () => new HostedSettingsError("invalid", "TenuVault received invalid shared settings.")
const tooLarge = () => new HostedSettingsError("too-large", "The shared settings exceed the 512 KB limit.")

export type HostedSettingsRequest =
  | { action: "read" | "delete" }
  | { action: "write"; expectedRevision: number; settings: HostedSettingsDocument }

export type HostedSettingsResponse =
  | { kind: "disabled"; revision: number }
  | { kind: "read" | "conflict"; revision: number; updatedAt: string; settings: HostedSettingsDocument }
  | { kind: "written"; revision: number; updatedAt: string }

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function scheduleOwner(value: unknown): ScheduleOwner | undefined {
  const owner = record(value)
  if (owner && isGuid(owner.installId) && typeof owner.since === "string" && Number.isFinite(Date.parse(owner.since))) {
    return { installId: owner.installId.toLowerCase(), since: owner.since }
  }
}

const isRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

export class HostedSettingsClient {
  constructor(private readonly apiBase: string, private readonly fetchImpl: typeof fetch) {}

  async request(identity: HostedSettingsIdentity, request: HostedSettingsRequest, signal: AbortSignal): Promise<HostedSettingsResponse> {
    const { installId, os, appVersion, tenantIdHash } = identity
    const proof = "publicClientProof" in identity ? { publicClientProof: identity.publicClientProof } : { idToken: identity.idToken }
    const fields = request.action === "write" ? { expectedRevision: request.expectedRevision, settings: request.settings } : {}
    const body = JSON.stringify({ action: request.action, ...fields, ...proof, installId, os, appVersion, tenantIdHash })
    if (Buffer.byteLength(body, "utf8") > 512 * 1024) throw tooLarge()
    let response: Response
    try {
      response = await this.fetchImpl(`${this.apiBase}/api/desktop-settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      })
    } catch (error) {
      const { guidance } = networkFailure(error, new URL(this.apiBase).host)
      throw new HostedSettingsError("offline", `Could not reach TenuVault. ${guidance}`)
    }
    const conflict = request.action === "write" && response.status === 409
    if (!response.ok && !conflict) {
      if (response.status === 403) {
        const data = record(await response.json().catch(() => null))
        if (data?.error === "admin_required") {
          throw new HostedSettingsError("admin-required", "Hosted sync requires an active Global Administrator or Intune Administrator role. If you already have one, check that the app registration includes directory roles in the ID token, then sign in again.")
        }
        throw new HostedSettingsError("not-licensed", "Hosted sync needs a TenuVault license shared with this tenant or the tenant trial.")
      }
      void response.body?.cancel().catch(() => undefined)
      if (response.status === 401) throw signInError()
      if (response.status === 413) throw tooLarge()
      if (response.status === 400) throw new HostedSettingsError("invalid", "TenuVault could not accept the shared settings.")
      throw new HostedSettingsError("unavailable", "Shared settings are temporarily unavailable.")
    }
    const data = record(await response.json().catch(() => null))
    if (data?.enabled === false && request.action !== "write") {
      // A tenant without a document starts at revision zero.
      if (data.revision != null && !isRevision(data.revision)) throw invalidSettings()
      return { kind: "disabled", revision: data.revision ?? 0 }
    }
    if (conflict && data?.error === "revision_conflict" && data.revision === 0 && data.updatedAt === null && data.settings === null) {
      return { kind: "disabled", revision: 0 }
    }
    if (!data || !isRevision(data.revision) || typeof data.updatedAt !== "string" || !Number.isFinite(Date.parse(data.updatedAt))) throw invalidSettings()
    const { revision, updatedAt } = data
    if (request.action === "write" && !conflict) return { kind: "written", revision, updatedAt }
    if (conflict ? data.error !== "revision_conflict" : request.action !== "read" || data.enabled !== true) throw invalidSettings()
    const settings = record(data.settings)
    const app = record(settings?.app)
    const tenant = record(settings?.tenant)
    if (!app || !tenant) throw invalidSettings()
    return { kind: conflict ? "conflict" : "read", revision, updatedAt, settings: { app, tenant } }
  }
}
