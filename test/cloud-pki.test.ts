import { describe, expect, it } from "vitest"
import { credentialExpiry } from "../src/shared/intune/expiring"
import { INTUNE_TYPES, typeForFolder } from "../src/shared/intune/registry"
import { buildRestorePlan, buildUpdatePlan } from "../src/shared/intune/restore-plan"
import { tenantCredentialExpiringEvent } from "../src/shared/notifications/envelope"
import { graphPermissions, readerRoles, readerSetupArguments, setupScriptArguments } from "../src/shared/services/manifest"
import { DEFAULT_SELECTION, type ServiceSelection } from "../src/shared/services/modules"
import { fixture, jwt, scriptedGraph, TENANT } from "./helpers/backup-fixture"

const type = typeForFolder("CloudPkiAuthorities")!
const enabled: ServiceSelection = { services: ["intune"], areas: { intune: ["cloudPki"] } }
const scope = { excluded: INTUNE_TYPES.filter(t => t !== type && t.folder !== "DeviceConfigurations").map(t => t.folder) }
const read = "DeviceManagementCloudCA.Read.All"
const write = "DeviceManagementCloudCA.ReadWrite.All"
const path = "/beta/deviceManagement/cloudCertificationAuthority"
const authority = {
  id: "ca", displayName: "Root", certificationAuthorityStatus: "active", validityEndDateTime: "2027-01-01T00:00:00Z",
  extendedKeyUsages: ["client"], roleScopeTagIds: ["0"], signingRequest: "omit", certificateSigningRequest: "omit", leafCertificates: ["omit"], versions: ["omit"],
}
const backup = (selection: ServiceSelection, permission: string) => fixture(scriptedGraph({
  [path]: { value: [{ id: "ca", displayName: "Root" }] },
  [`${path}/ca`]: authority,
}), { services: () => selection, getToken: async () => jwt({ scp: `DeviceManagementConfiguration.Read.All ${permission}`.trim() }) })

describe("Cloud PKI", () => {
  it("adds only the read permission, and only on request, even with restore access", () => {
    const choice = { intune: { access: "restore", areas: ["cloudPki"] } } as const
    expect(graphPermissions({ intune: { access: "restore" } }, "delegated")).not.toContain(read)
    expect(readerRoles()).not.toContain(read)
    for (const permissions of [graphPermissions(choice, "delegated"), readerRoles(choice)]) {
      expect(permissions).toContain(read)
      expect(permissions).not.toContain(write)
    }
    expect(setupScriptArguments(choice)).toContain("-Areas CloudPki")
    expect(readerSetupArguments(enabled)).toBe(" -Areas CloudPki")
  })

  it("makes no requests when off or without consent and gives one notice for missing consent", async () => {
    for (const selection of [DEFAULT_SELECTION, enabled]) {
      const run = backup(selection, selection === enabled ? "" : read)
      const job = await run.run({ scope })
      expect(run.requests.map(request => request.path)).toEqual(["/beta/deviceManagement/deviceConfigurations"])
      expect(job.results?.notices.filter(notice => notice.message.includes(read))).toHaveLength(selection === enabled ? 1 : 0)
      expect((await run.manifest(job)).Coverage).toBe(selection === enabled ? "Incomplete" : "Complete")
    }
  })

  it.each([read, write])("stores only authority metadata with %s and records the expiry", async permission => {
    const run = backup(enabled, permission)
    const job = await run.run({ scope })
    const saved = (await run.file(job, "CloudPkiAuthorities/Root.json"))!
    expect(saved).toMatchObject({ id: "ca", displayName: "Root", extendedKeyUsages: ["client"], roleScopeTagIds: ["0"] })
    expect(JSON.stringify(saved)).not.toContain("omit")
    expect(job.expiringCredentials).toEqual([{ folder: type.folder, id: "ca", name: "Root", expiresAt: authority.validityEndDateTime }])
    expect(() => buildRestorePlan(type, saved)).toThrow(/private signing key/)
    expect(() => buildUpdatePlan(type, saved, "ca", {})).toThrow(/private signing key/)
  })

  it.each(["paused", "revoked", "unknown", "signingPending", "unknownFutureValue"])("ignores authorities with status %s", certificationAuthorityStatus => {
    expect(credentialExpiry(type.folder, { ...authority, certificationAuthorityStatus }, "Root")).toBeUndefined()
  })

  it("ignores authorities without a status", () => {
    expect(credentialExpiry(type.folder, { id: authority.id, validityEndDateTime: authority.validityEndDateTime }, "Root")).toBeUndefined()
  })

  it("sends a critical expired alert for an expired authority", () => {
    const credential = credentialExpiry(type.folder, { ...authority, certificationAuthorityStatus: "expired" }, "Root")!
    expect(credential.expiresAt).toBe(authority.validityEndDateTime)
    const event = tenantCredentialExpiringEvent({ credential, daysLeft: -1, tenantId: TENANT, occurredAt: "2027-01-02T00:00:00Z", source: "desktop" })
    expect(event).toMatchObject({ severity: "critical", title: expect.stringContaining("has expired") })
  })

  it("alerts for active authorities at the standard thresholds", () => {
    const credential = credentialExpiry(type.folder, authority, "Root")!
    const event = (daysLeft: number) => tenantCredentialExpiringEvent({ credential, daysLeft, tenantId: TENANT, occurredAt: "2026-12-01T00:00:00Z", source: "desktop" })
    expect(event(31)).toBeNull()
    expect(event(30)).toMatchObject({ severity: "warning", title: expect.stringContaining("Cloud PKI") })
    expect(event(7)?.severity).toBe("critical")
    expect(event(-1)?.title).toContain("has expired")
  })
})
