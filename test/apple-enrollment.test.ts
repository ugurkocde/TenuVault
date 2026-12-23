import { describe, expect, it } from "vitest"
import { compareObjects } from "../src/portal/app/api/detect-drifts/route"
import { verifySnapshot } from "../src/portal/lib/policies/backup-manifest"
import { graphCaller, Restorer } from "../src/portal/lib/policies/graph-restore"
import { saveWrite, writeRecords } from "../src/main/storage/restore-journal"
import { extractAssignmentGroupIds } from "../src/shared/intune/assigned-groups"
import { sameSnapshot } from "../src/shared/intune/compare"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { readEntries, readObject } from "../src/shared/intune/read"
import { buildUpdatePlan } from "../src/shared/intune/restore-plan"

const type = typeForFolder("AppleAutomatedEnrollment")!
const path = "backup/AppleAutomatedEnrollment/Example.json"
const token = { id: "original", tokenName: "Enrollment", appleIdentifier: "account" }
const collection = `${type.path}/original/enrollmentProfiles`
const emptyVpp = "00000000-0000-0000-0000-000000000000"
const shared = {
  description: "Enrollment", requiresUserAuthentication: true, configurationEndpointUrl: "https://example.invalid/enroll",
  enableAuthenticationViaCompanyPortal: false, requireCompanyPortalOnSetupAssistantEnrolledDevices: false,
  isDefault: false, supervisedModeEnabled: true, supportDepartment: "IT", isMandatory: true, locationDisabled: false,
  supportPhoneNumber: "123456789", profileRemovalDisabled: true, restoreBlocked: false, appleIdDisabled: true,
  termsAndConditionsDisabled: false, touchIdDisabled: false, applePayDisabled: false, siriDisabled: true, diagnosticsDisabled: false,
  displayToneSetupDisabled: false, privacyPaneDisabled: false, screenTimeScreenDisabled: false, deviceNameTemplate: "",
  configurationWebUrl: true, enabledSkipKeys: ["Siri", "AppleID"], enrollmentTimeAzureAdGroupIds: [],
  waitForDeviceConfiguredConfirmation: true, passCodeDisabled: false, zoomDisabled: false,
}
const mac = {
  ...shared, id: "original_mac", displayName: "Mac enrollment", "@odata.type": "#microsoft.graph.depMacOSEnrollmentProfile",
  registrationDisabled: false, fileVaultDisabled: false, iCloudDiagnosticsDisabled: false, iCloudStorageDisabled: false,
  chooseYourLockScreenDisabled: false, accessibilityScreenDisabled: false, autoUnlockWithWatchDisabled: false,
  skipPrimarySetupAccountCreation: false, setPrimarySetupAccountAsRegularUser: true, dontAutoPopulatePrimaryAccountInfo: false,
  primaryAccountFullName: "", primaryAccountUserName: "", enableRestrictEditing: true, adminAccountUserName: "",
  adminAccountFullName: "", adminAccountPassword: null, hideAdminAccount: true, requestRequiresNetworkTether: false,
  autoAdvanceSetupEnabled: false, usePlatformSSODuringSetupAssistant: false,
  depProfileAdminAccountPasswordRotationSetting: { autoRotationPeriodInDays: 180, depProfileDelayAutoRotationSetting: null },
}
const ios = {
  ...shared, id: "original_ios", displayName: "Tablet enrollment", "@odata.type": "#microsoft.graph.depIOSEnrollmentProfile",
  iTunesPairingMode: "disallow", restoreFromAndroidDisabled: false, awaitDeviceConfiguredConfirmation: true,
  sharedIPadMaximumUserCount: 0, enableSharedIPad: false, companyPortalVppTokenId: emptyVpp, enableSingleAppEnrollmentMode: false,
  homeButtonScreenDisabled: false, iMessageAndFaceTimeScreenDisabled: false, onBoardingScreenDisabled: false,
  simSetupScreenDisabled: false, softwareUpdateScreenDisabled: false, watchMigrationScreenDisabled: false,
  appearanceScreenDisabled: false, expressLanguageScreenDisabled: false, preferredLanguageScreenDisabled: false,
  deviceToDeviceMigrationDisabled: false, welcomeScreenDisabled: false, restoreCompletedScreenDisabled: false,
  updateCompleteScreenDisabled: false, forceTemporarySession: false, temporarySessionTimeoutInSeconds: 0,
  userSessionTimeoutInSeconds: 0, passcodeLockGracePeriodInSeconds: null, carrierActivationUrl: "",
  userlessSharedAadModeEnabled: false, managementCertificates: [],
}
const backup = (...enrollmentProfiles: Item[]) => ({ ...token, enrollmentProfiles })
const options = { mode: "replace", assignments: false } as const

function fixture(live: Item[], tokens: Item[] = [token], tenant?: string) {
  const writes: unknown[] = []
  const reads: string[] = []
  const graph = graphCaller("", async (url, init) => {
    const resource = String(url).split("/beta/")[1]!
    if (init?.method !== "GET") {
      writes.push([init?.method, resource, init?.body && JSON.parse(String(init.body))])
      if (tenant === "lost") throw new Error("Dropped response")
      return Response.json({ id: "original_new" }, { status: 201 })
    }
    reads.push(resource)
    if (resource === type.path) return Response.json({ value: tokens })
    if (resource.endsWith("/enrollmentProfiles")) return Response.json({ value: live })
    const found = tokens.find(item => resource === `${type.path}/${item.id}`)
    return found ? Response.json(found) : new Response(null, { status: 404 })
  }, { tenant })
  return { graph, reads, writes, restorer: new Restorer(graph, options) }
}

describe("Apple automated enrollment", () => {
  it("ignores sync counters, extra live profiles and read-only values in 0.5 snapshots", async () => {
    const profile = { id: mac.id, displayName: "Mac", "@odata.type": mac["@odata.type"], configurationEndpointUrl: "old" }
    const old = { ...backup({ ...profile, adminAccountPassword: null }), syncedDeviceCount: 2 }
    verifySnapshot(old, { id: token.id, hash: "Z6NcJ5FGsqaF7e65mELoRy" })
    const current = { ...backup(profile), lastSyncTriggeredDateTime: "today", lastSuccessfulSyncDateTime: "today", lastSyncErrorCode: 0, syncedDeviceCount: 3 }
    expect(sameSnapshot(old, current)).toBe(true)
    expect(compareObjects(old, current)).toEqual([])
    expect(compareObjects(old, backup({ ...profile, siriDisabled: true }))).toHaveLength(1)
    const { restorer, writes } = fixture([{ ...profile, configurationEndpointUrl: "new" }, ios])
    expect(await restorer.restore(path, old)).toMatchObject({ success: true, action: "unchanged" })
    expect(writes).toEqual([])
  })

  it("reviews and sends all writable fields on PATCH and POST, never the token", async () => {
    const live = [{ ...mac, description: "Old" }]
    const { restorer, writes } = fixture(live)
    const source = backup({ ...mac, adminAccountPassword: null, configurationEndpointUrl: "hidden", isDefault: false }, { ...ios, sharedIPadMaximumUserCount: null, passcodeLockGracePeriodInSeconds: 30 })
    expect(type.review!(source, backup(...live)).map(c => [c.label, c.to])).toEqual([[mac.displayName, "Updated profile"], [ios.displayName, "New profile"]])
    expect(await restorer.restore(path, source)).toMatchObject({ success: true })
    const { id: _mac, configurationEndpointUrl: _url, isDefault: _default, adminAccountPassword: _password, ...patch } = mac
    const { id: _ios, configurationEndpointUrl: _endpoint, isDefault: _iosDefault, passcodeLockGracePeriodInSeconds: _grace, ...post } = ios
    expect(writes).toEqual([["PATCH", `${collection}/original_mac`, patch], ["POST", collection, { ...post, sharedIPadMaximumUserCount: 0 }]])
    expect(buildUpdatePlan(type, backup({ ...ios, enableSharedIPad: true, passcodeLockGracePeriodInSeconds: 30 }), token.id, { current: backup() })[0]!.body.passcodeLockGracePeriodInSeconds).toBe(30)
  })

  it("uses only waitFor on iOS PATCH and synchronizes both aliases on POST", () => {
    const { waitForDeviceConfiguredConfirmation: _wait, awaitDeviceConfiguredConfirmation: _await, ...base } = ios
    const variants: Item[] = [{ awaitDeviceConfiguredConfirmation: false }, { waitForDeviceConfiguredConfirmation: false },
      { waitForDeviceConfiguredConfirmation: false, awaitDeviceConfiguredConfirmation: true }, { awaitDeviceConfiguredConfirmation: true }]
    for (const fields of variants) {
      const expected = fields.waitForDeviceConfiguredConfirmation ?? fields.awaitDeviceConfiguredConfirmation
      const plan = (current: Item) => buildUpdatePlan(type, backup({ ...base, ...fields }), token.id, { current })[0]!.body
      const patch = plan(backup({ ...ios, description: "Old" }))
      expect(patch.waitForDeviceConfiguredConfirmation).toBe(expected)
      expect(patch).not.toHaveProperty("awaitDeviceConfiguredConfirmation")
      expect(plan(backup())).toMatchObject({ waitForDeviceConfiguredConfirmation: expected, awaitDeviceConfiguredConfirmation: expected })
    }
  })

  it("supplies the empty VPP ID on iOS POST even without user affinity", () => {
    const { companyPortalVppTokenId: _vpp, ...base } = ios
    const variants: Item[] = [{}, { companyPortalVppTokenId: null }, { companyPortalVppTokenId: "" }]
    for (const fields of variants) {
      const source = backup({ ...base, ...fields, requiresUserAuthentication: false })
      expect(buildUpdatePlan(type, source, token.id, { current: backup() })[0]!.body.companyPortalVppTokenId).toBe(emptyVpp)
    }
  })

  it("ignores collection order in review, restore and drift while preserving the original write order", () => {
    const source = backup(mac, { ...ios, enrollmentTimeAzureAdGroupIds: ["b", "a"] })
    const current = backup({ ...ios, enrollmentTimeAzureAdGroupIds: ["a", "b"], enabledSkipKeys: ["AppleID", "Siri"] }, mac)
    expect(sameSnapshot(source, current)).toBe(true)
    expect(compareObjects(source, current)).toEqual([])
    expect(type.review!(source, current)).toEqual([])
    expect(buildUpdatePlan(type, source, token.id, { current })).toEqual([])
    expect(buildUpdatePlan(type, source, token.id, { current: backup(mac) })[0]!.body).toMatchObject({
      enabledSkipKeys: ["Siri", "AppleID"], enrollmentTimeAzureAdGroupIds: ["b", "a"],
    })
  })

  it("reads an empty token list without any detail requests", async () => {
    expect(await readEntries(type, { list: async () => [], get: async () => { throw new Error() } })).toEqual([])
  })

  it("keeps live settings unknown to an older backup and leaves an existing default alone", () => {
    const current = backup({ ...mac, isDefault: true, description: "Changed", zoomDisabled: true })
    const { zoomDisabled: _zoom, ...older } = mac
    const plan = buildUpdatePlan(type, backup({ ...older, isDefault: true }), token.id, { current })
    expect(plan).toHaveLength(1)
    expect(plan[0]?.body).toMatchObject({ description: mac.description, zoomDisabled: true })
  })

  it("refuses absent or ambiguous tokens and all copies", async () => {
    for (const tokens of [[], ["one", "two"].map(id => ({ ...token, id }))]) {
      const { restorer, writes, graph } = fixture([], tokens)
      expect((await restorer.restore(path, backup(mac))).error).toMatch(/uploaded again/)
      for (const crossTenant of [false, true]) expect((await new Restorer(graph, { ...options, mode: "copy", crossTenant }).restore(path, backup(mac))).error).toMatch(/same tenant/)
      expect(writes).toEqual([])
    }
  })

  it("matches re-uploaded tokens by both fields and profiles only by unique name and type", async () => {
    const replacement = { ...mac, id: "new_a", description: "Old" }
    for (const live of [[replacement], [replacement, { ...replacement, id: "new_b" }]]) {
      const { restorer, writes } = fixture(live, [{ ...token, id: "new" }, { ...token, id: "other", appleIdentifier: "other" }])
      expect((await restorer.restore(path, backup(mac))).success).toBe(true)
      expect(writes).toEqual([[live.length === 1 ? "PATCH" : "POST", `${type.path}/new/enrollmentProfiles${live.length === 1 ? "/new_a" : ""}`, expect.anything()]])
    }
  })

  it.each([200, 403, 404])("refuses an incomplete or refused profile listing (%s)", async status => {
    const { graph, writes } = fixture([])
    const response: Item = status === 200 ? { value: [], "@odata.nextLink": "" } : {}
    const restorer = new Restorer(async (method, path, body, options) => path === collection
      ? { status, body: response } : graph(method, path, body, options), options)
    expect((await restorer.restore(path, backup(mac))).success).toBe(false)
    expect(writes).toEqual([])
  })

  it("sets existing defaults without a body and warns for new defaults, passwords and unsupported profiles", async () => {
    const source = backup({ ...mac, isDefault: true }, { ...ios, isDefault: true, adminAccountUserName: "local", adminAccountPassword: "discard" }, { ...mac, id: "tv", displayName: "TV", "@odata.type": "#microsoft.graph.depTvOSEnrollmentProfile" })
    const { restorer, writes } = fixture([mac])
    const result = await restorer.restore(path, source)
    expect(writes).toEqual([["POST", `${collection}/original_mac/setDefaultProfile`, undefined], ["POST", collection, expect.anything()]])
    expect(result.warnings).toHaveLength(3)
    for (const text of ["default", "password", "TV"]) expect(result.warnings?.join(" ")).toContain(text)
    const stored = await readObject(type, token.id, { get: async () => ({ ...token }), list: async () => source.enrollmentProfiles })
    expect(JSON.stringify({ stored, writes, result })).not.toContain("adminAccountPassword")
  })

  it("checks remapped groups and VPP tokens before any profile writes", async () => {
    const old = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    const source = backup(mac, { ...ios, enrollmentTimeAzureAdGroupIds: [old], companyPortalVppTokenId: id })
    expect(extractAssignmentGroupIds(source)).toEqual([old])
    const { restorer, reads, writes } = fixture([])
    restorer.mapGroups([{ sourceId: old, targetId: id }])
    expect((await restorer.restore(path, source)).error).toMatch(/enrollment groups/)
    expect(reads).toContain(`groups/${id}`)
    expect((await restorer.restore(path, backup({ ...ios, companyPortalVppTokenId: id }))).error).toMatch(/VPP token/)
    expect(writes).toEqual([])
  })

  it("writes only verified group and VPP references, including after a remap", async () => {
    const old = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    const { graph, writes } = fixture([])
    const restorer = new Restorer(async (method, path, body, options) =>
      [`groups/${id}`, `deviceAppManagement/vppTokens/${id}`].includes(path) ? { status: 200, body: { id } } : graph(method, path, body, options), options)
    restorer.mapGroups([{ sourceId: old, targetId: id }])
    const result = await restorer.restore(path, backup({ ...ios, enrollmentTimeAzureAdGroupIds: [old], companyPortalVppTokenId: id }))
    expect(result.success).toBe(true)
    expect(writes).toEqual([["POST", collection, expect.objectContaining({ enrollmentTimeAzureAdGroupIds: [id], companyPortalVppTokenId: id })]])
  })

  it.each(["lost", "completed"])("binds a %s create response to its source across retries", async tenant => {
    const live: Item[] = []
    const { restorer, graph, writes } = fixture(live, [token], tenant)
    expect((await restorer.restore(path, backup(mac))).success).toBe(tenant === "completed")
    const record = writeRecords().find(r => r.tenant === tenant)!
    expect(record).toMatchObject({ sourceId: mac.id, path: collection, state: tenant === "lost" ? "uncertain" : "complete" })
    live.push({ ...mac, id: "original_new", enabledSkipKeys: ["AppleID", "Siri"] })
    const retry = () => new Restorer(graph, options).restore(path, backup(mac))
    if (tenant === "lost") {
      expect((await retry()).error).toMatch(/uncertain/)
      saveWrite({ ...record, state: "reconciled", objectId: "original_new" })
    }
    expect(await retry()).toMatchObject({ success: true, action: "unchanged" })
    expect(writes).toHaveLength(1)
  })
})
