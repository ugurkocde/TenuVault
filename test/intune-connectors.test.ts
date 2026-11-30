import { describe, expect, it } from "vitest"
import { credentialExpiry, type ExpiringCredential } from "../src/shared/intune/expiring"
import { readEntries, readObject } from "../src/shared/intune/read"
import { INTUNE_TYPES, itemName, typeForFolder, type Item } from "../src/shared/intune/registry"
import { restoreCapabilities } from "../src/shared/intune/restore-plan"
import { tenantCredentialExpiringEvent } from "../src/shared/notifications/envelope"
import { moduleForFolder } from "../src/shared/services/modules"
import { fixture, scriptedGraph } from "./helpers/backup-fixture"

/**
 * Connectors and tokens: backed up as a record of what the tenant set up, never restored. Responses are
 * shaped like the lab tenant's answers of 2026-11-30, with fictional values; Apple and Google bound values
 * and secrets are invented here and must never reach a snapshot.
 */

const FOLDERS = ["ApplePushCertificate", "VppTokens", "CertificateConnectors", "MobileThreatDefenseConnectors", "DeviceManagementPartners", "ComplianceManagementPartners", "RemoteAssistancePartners", "ManagedGooglePlay"]
const APPLE_ID = "apple-admin@contoso.example"

const apns: Item = {
  "@odata.context": "ctx",
  id: "320446bc-0000-0000-0000-000000000000",
  appleIdentifier: APPLE_ID,
  topicIdentifier: "com.apple.mgmt.External.00000000-0000-0000-0000-000000000000",
  lastModifiedDateTime: "2026-11-29T20:24:24Z",
  expirationDateTime: "2026-12-10T13:22:33Z",
  certificateUploadStatus: null,
  certificateUploadFailureReason: null,
  certificateSerialNumber: "78A825B04C3C1094",
  certificate: "MIIC-fictional-certificate",
}
const vpp: Item = {
  id: "vpp-1",
  displayName: "Contoso VPP",
  organizationName: "Contoso",
  appleId: APPLE_ID,
  vppTokenAccountType: "business",
  expirationDateTime: "2027-01-05T00:00:00Z",
  lastSyncDateTime: "2026-11-30T01:00:00Z",
  lastSyncStatus: "completed",
  state: "valid",
  token: "fictional-vpp-token-secret",
  automaticallyUpdateApps: true,
  countryOrRegion: "us",
  locationName: "Main",
  dataSharingConsentGranted: true,
  roleScopeTagIds: ["0"],
  tokenActionResults: [],
}
const googlePlay: Item = {
  id: "androidManagedStoreAccountEnterpriseSettings",
  bindStatus: "boundAndValidated",
  managedGooglePlayEnterpriseType: "managedGoogleDomain",
  lastAppSyncDateTime: "2026-11-30T01:00:00Z",
  lastAppSyncStatus: "success",
  ownerUserPrincipalName: "owner@contoso.example",
  ownerOrganizationName: "Contoso",
  lastModifiedDateTime: "2026-09-25T20:22:54Z",
  enrollmentTarget: "targetedAsEnrollmentRestrictions",
  targetGroupIds: [],
  deviceOwnerManagementEnabled: true,
  androidDeviceOwnerFullyManagedEnrollmentEnabled: true,
  managedGooglePlayInitialScopeTagIds: [],
  companyCodes: [{ companyCode: "fictional", enrollmentToken: "fictional-enrollment-token", qrCodeContent: "{}" }],
}
const mde: Item = { id: "fc780465-2017-40d4-a0c5-307022471b92", lastHeartbeatDateTime: "2026-03-04T19:45:15Z", partnerState: "unresponsive", windowsEnabled: true, microsoftDefenderForEndpointAttachEnabled: true, partnerDisplayName: null }

async function read(folder: string, answer: Item) {
  const type = typeForFolder(folder)!
  const graph = { get: async () => structuredClone(answer), list: async () => [structuredClone(answer)] }
  const [entry] = await readEntries(type, graph)
  return readObject(type, entry!.id as string, graph)
}

describe("connectors and tokens", () => {
  it("are records only: no restore, no write permission asked for at setup beyond what Intune already uses", () => {
    for (const folder of FOLDERS) {
      const type = typeForFolder(folder)!
      expect(type.restore, folder).toBe("metadata")
      expect(type.inventory, folder).toBe(true)
      expect(restoreCapabilities(type, { id: "x" })).toEqual({ blocker: expect.stringMatching(/backed up as a record only/), replaceBlocker: expect.stringMatching(/backed up as a record only/) })
      expect(moduleForFolder(folder)?.area.id).toBe("connectors")
    }
    // Microsoft documents these families for the reads (Graph permission references of each endpoint).
    expect(moduleForFolder("ApplePushCertificate")?.part.backup.delegated).toEqual([["DeviceManagementServiceConfig.Read.All", "DeviceManagementServiceConfig.ReadWrite.All"]])
    expect(moduleForFolder("CertificateConnectors")?.part.backup.delegated).toEqual([["DeviceManagementConfiguration.Read.All", "DeviceManagementConfiguration.ReadWrite.All"]])
    expect(moduleForFolder("ManagedGooglePlay")?.part.backup.delegated).toEqual([["DeviceManagementConfiguration.Read.All", "DeviceManagementConfiguration.ReadWrite.All"]])
    expect(INTUNE_TYPES.filter((type) => moduleForFolder(type.folder)?.area.id === "connectors").map((type) => type.folder)).toEqual(FOLDERS)
  })

  it("never store the push certificate, VPP token or Google enrollment codes, nor values that change on their own", async () => {
    const certificate = await read("ApplePushCertificate", apns)
    expect(certificate).toEqual({ id: "ApplePushCertificate", appleIdentifier: APPLE_ID, topicIdentifier: apns.topicIdentifier, certificateSerialNumber: "78A825B04C3C1094", expirationDateTime: "2026-12-10T13:22:33Z", lastModifiedDateTime: "2026-11-29T20:24:24Z" })
    const token = await read("VppTokens", vpp)
    expect(token).not.toHaveProperty("token")
    for (const key of ["lastSyncDateTime", "lastSyncStatus", "state", "tokenActionResults"]) expect(token).not.toHaveProperty(key)
    expect(token).toMatchObject({ displayName: "Contoso VPP", expirationDateTime: "2027-01-05T00:00:00Z" })
    const play = await read("ManagedGooglePlay", googlePlay)
    expect(play).not.toHaveProperty("companyCodes")
    expect(play).not.toHaveProperty("lastAppSyncDateTime")
    expect(play).toMatchObject({ id: "ManagedGooglePlay", bindStatus: "boundAndValidated", ownerOrganizationName: "Contoso" })
    const connector = await read("MobileThreatDefenseConnectors", mde)
    expect(connector).not.toHaveProperty("lastHeartbeatDateTime")
    expect(connector).not.toHaveProperty("partnerState")
  })

  it("name a connector Graph leaves unnamed by its partner, and a VPP token by its organization", () => {
    expect(itemName(typeForFolder("MobileThreatDefenseConnectors")!, mde)).toBe("Microsoft Defender for Endpoint")
    expect(itemName(typeForFolder("MobileThreatDefenseConnectors")!, { id: "other-partner", partnerDisplayName: "Fictional MTD" })).toBe("Fictional MTD")
    expect(itemName(typeForFolder("VppTokens")!, { ...vpp, displayName: "" })).toBe("Contoso")
    expect(itemName(typeForFolder("CertificateConnectors")!, { id: "c1", displayName: "", machineName: "NDES01" })).toBe("NDES01")
  })

  it("leave out the partner entries Intune lists for every tenant until someone sets one up", () => {
    const skip = (folder: string, item: Item) => typeForFolder(folder)!.skip?.(item)
    expect(skip("DeviceManagementPartners", { displayName: "Fictional MDM", partnerState: "unknown", isConfigured: false })).toBeTruthy()
    expect(skip("DeviceManagementPartners", { displayName: "Fictional MDM", partnerState: "enabled", isConfigured: true })).toBeUndefined()
    expect(skip("ComplianceManagementPartners", { displayName: "Fictional", partnerState: "unknown", iosOnboarded: false })).toBeTruthy()
    expect(skip("ComplianceManagementPartners", { displayName: "Fictional", partnerState: "unknown", iosOnboarded: true })).toBeUndefined()
    expect(skip("RemoteAssistancePartners", { displayName: "Fictional", onboardingStatus: "notOnboarded" })).toBeTruthy()
    expect(skip("RemoteAssistancePartners", { displayName: "Fictional", onboardingStatus: "onboarded" })).toBeUndefined()
    expect(skip("ManagedGooglePlay", { bindStatus: "notBound" })).toBeTruthy()
    expect(skip("ManagedGooglePlay", googlePlay)).toBeUndefined()
  })
})

describe("expiry of the Apple push certificate and VPP tokens", () => {
  const credential: ExpiringCredential = { folder: "ApplePushCertificate", id: "ApplePushCertificate", name: "Apple MDM push certificate", expiresAt: "2026-12-10T13:22:33Z" }
  const event = (daysLeft: number, value = credential) => tenantCredentialExpiringEvent({ tenantId: "11111111-1111-1111-1111-111111111111", tenantName: "Contoso", occurredAt: "2026-11-30T00:00:00Z", credential: value, daysLeft, source: "desktop" })

  it("is read from the backed-up snapshot of those two types only", () => {
    expect(credentialExpiry("ApplePushCertificate", { id: "ApplePushCertificate", expirationDateTime: "2026-12-10T13:22:33Z" }, "Apple MDM push certificate")).toEqual(credential)
    expect(credentialExpiry("VppTokens", { id: "vpp-1", expirationDateTime: "2027-01-05T00:00:00Z" }, "Contoso VPP")).toEqual({ folder: "VppTokens", id: "vpp-1", name: "Contoso VPP", expiresAt: "2027-01-05T00:00:00Z" })
    expect(credentialExpiry("AppleAutomatedEnrollment", { id: "dep", expirationDateTime: "2027-01-05T00:00:00Z" }, "DEP")).toBeUndefined()
    expect(credentialExpiry("VppTokens", { id: "vpp-1", expirationDateTime: "" }, "No date")).toBeUndefined()
  })

  it("alerts once per band, 30 days, 7 days and expired, and stays quiet before", () => {
    expect(event(31)).toBeNull()
    const month = event(30)!
    const week = event(7)!
    const expired = event(0)!
    expect([month.type, week.type, expired.type]).toEqual(["credential.expiring", "credential.expiring", "credential.expiring"])
    expect([month.severity, week.severity, expired.severity]).toEqual(["warning", "critical", "critical"])
    expect(new Set([month.eventId, week.eventId, expired.eventId]).size).toBe(3)
    // The same credential and band always makes the same event, so later backups do not repeat it.
    expect(event(29)!.eventId).toBe(month.eventId)
    // A renewed certificate has a new date, so its next warning is a new alert.
    expect(event(30, { ...credential, expiresAt: "2027-12-10T13:22:33Z" })!.eventId).not.toBe(month.eventId)
    expect(month.title).toBe("Apple MDM push certificate expires in 30 days: Contoso")
    expect(expired.title).toBe("Apple MDM push certificate has expired: Contoso")
    expect(expired.summary).toMatch(/no longer check in.*another Apple ID.*same Apple ID that created it/)
  })

  it("names a VPP token and says where to renew it, and never carries the Apple ID", () => {
    const vppEvent = event(5, { folder: "VppTokens", id: "vpp-1", name: "Contoso VPP", expiresAt: "2026-12-05T00:00:00Z" })!
    expect(vppEvent.title).toBe("Apple VPP token Contoso VPP expires in 5 days: Contoso")
    expect(vppEvent.summary).toMatch(/Apple Business Manager/)
    expect(JSON.stringify([vppEvent, event(0)])).not.toContain(APPLE_ID)
  })

  it("is what a backup records for the alerts, names and dates only", async () => {
    const setup = fixture(scriptedGraph({
      "/beta/deviceManagement/applePushNotificationCertificate": apns,
      "/beta/deviceAppManagement/vppTokens": { value: [vpp] },
      "/beta/deviceAppManagement/vppTokens/vpp-1": vpp,
    }), { services: () => ({ services: ["intune"] }) })
    const job = await setup.run()
    expect(job.status).toBe("Completed")
    // Objects are read in parallel, so in no fixed order.
    expect([...job.expiringCredentials!].sort((a, b) => a.folder.localeCompare(b.folder))).toEqual([
      { folder: "ApplePushCertificate", id: "ApplePushCertificate", name: "Apple MDM push certificate", expiresAt: "2026-12-10T13:22:33Z" },
      { folder: "VppTokens", id: "vpp-1", name: "Contoso VPP", expiresAt: "2027-01-05T00:00:00Z" },
    ])
    expect(JSON.stringify(await setup.file(job, "VppTokens/Contoso VPP.json"))).not.toContain("fictional-vpp-token-secret")
    // Records of what is connected are not counted as policies.
    expect((await setup.manifest(job)).ItemCounts).toMatchObject({ ApplePushCertificate: 1, VppTokens: 1 })
  })

  it("treats a tenant without a push certificate as not configured, not as a failed read", async () => {
    const setup = fixture(scriptedGraph({}), { services: () => ({ services: ["intune"] }) })
    const job = await setup.run()
    expect(job.outcomes?.types.find((type) => type.folder === "ApplePushCertificate")).toMatchObject({ outcome: "notConfigured" })
    expect(job.expiringCredentials).toBeUndefined()
  })
})
