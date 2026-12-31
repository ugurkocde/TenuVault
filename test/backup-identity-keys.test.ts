vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

import { describe, expect, it, vi } from "vitest"
import { ENTRA_DIRECTORY_TYPES as TYPES, DIRECTORY_SCHEMAS, assertDirectorySnapshot } from "../src/shared/intune/entra-directory"
import { INTUNE_TYPES, type Item } from "../src/shared/intune/registry"
import { listPath, listSnapshot } from "../src/shared/intune/read"
import { MANAGED_DEVICES_PATH, attachIntuneKeys, collectIntuneDeviceKeys, isUsableSerial } from "../src/main/backup/device-keys"
import { LARGE_BACKUP_CONTAINER, backupBlobName } from "../src/shared/backup-storage"
import { fixture, scriptedGraph, refusal } from "./helpers/backup-fixture"

const user = TYPES.find(type => type.folder === "Users")!
const devices = TYPES.find(type => type.folder === "EntraDevices")!
const id = "00000000-0000-4000-8000-000000000001"
const deviceId = "00000000-0000-4000-8000-0000000000d1"
const only = (...folders: string[]) => ({ excluded: INTUNE_TYPES.filter(type => !folders.includes(type.folder)).map(type => type.folder) })
const extension = Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`extensionAttribute${index + 1}`, `Contoso ${index + 1}`]))
const keys = async (...devicesOnPages: Item[][]) => collectIntuneDeviceKeys((async function* () { yield* devicesOnPages })())
const managed = (azureADDeviceId: string, serialNumber: string, extra: Item = {}): Item => ({ id: `managed-${azureADDeviceId}-${serialNumber}`, azureADDeviceId, serialNumber, manufacturer: "Contoso", model: "Laptop 1", ...extra })

describe("user profile extras", () => {
  it("keeps the three new properties and drops everything unknown", () => {
    const snapshot = listSnapshot(user, { id, displayName: "Contoso User", faxNumber: "+1 555 0100", employeeOrgData: { division: "Sales", costCenter: "100", other: "x" }, onPremisesExtensionAttributes: { ...extension, extensionAttribute16: "x" }, aboutMe: "private", manager: { id } })
    expect(snapshot).toMatchObject({ faxNumber: "+1 555 0100", employeeOrgData: { division: "Sales", costCenter: "100" }, onPremisesExtensionAttributes: extension })
    expect(snapshot).not.toHaveProperty("aboutMe")
    expect(snapshot.employeeOrgData).not.toHaveProperty("other")
    expect(snapshot.onPremisesExtensionAttributes).not.toHaveProperty("extensionAttribute16")
    expect(Object.keys(DIRECTORY_SCHEMAS.Users.onPremisesExtensionAttributes)).toHaveLength(15)
  })
  it("selects the new properties in the users list query and never selects derived keys", () => {
    const select = user.listQuery!.match(/\$select=([^&]*)/)![1]!.split(",")
    expect(select).toEqual(expect.arrayContaining(["faxNumber", "employeeOrgData", "onPremisesExtensionAttributes"]))
    expect(select).not.toContain("intuneKeys")
    const deviceSelect = devices.listQuery!.match(/\$select=([^&]*)/)![1]!.split(",")
    expect(deviceSelect).toContain("physicalIds")
    expect(deviceSelect).not.toContain("intuneKeys")
  })
  it("still imports a user snapshot captured before these properties existed", () => {
    expect(() => assertDirectorySnapshot("Users", { id, displayName: "Contoso User", manager: { id: null, complete: true } })).not.toThrow()
    expect(() => assertDirectorySnapshot("Users", { id, onPremisesExtensionAttributes: extension, employeeOrgData: { division: "Sales" }, manager: { id: null, complete: true } })).not.toThrow()
    expect(() => assertDirectorySnapshot("Users", { id, onPremisesExtensionAttributes: { extensionAttribute16: "x" }, manager: { id: null, complete: true } })).toThrow("outside its allowlist")
  })
})

describe("device physicalIds", () => {
  const physicalIds = ["[GID]:g:1", "[USER-GID]:u", "[USER-HWID]:u", "[ZTDID]:a", "[HWID]:h", "[OrderId]:o", "[zTDID]:x", "ZTDID:y", "x[HWID]:z"]
  it("keeps only ZTDID, HWID and OrderId entries at capture", () => {
    expect(listSnapshot(devices, { id, deviceId, physicalIds }).physicalIds).toEqual(["[HWID]:h", "[OrderId]:o", "[ZTDID]:a"])
  })
  it("rejects any other prefix on import and accepts the kept ones", () => {
    expect(() => assertDirectorySnapshot("EntraDevices", { id, physicalIds: ["[ZTDID]:a", "[HWID]:h", "[OrderId]:o"] })).not.toThrow()
    expect(() => assertDirectorySnapshot("EntraDevices", { id, physicalIds: ["[ZTDID]:a", "[GID]:g:1"] })).toThrow("Invalid directory device identifier")
    expect(() => assertDirectorySnapshot("EntraDevices", { id, physicalIds: "[ZTDID]:a" })).toThrow("Invalid directory device identifier")
  })
})

describe("device intuneKeys", () => {
  it("accepts an old snapshot without the new fields and validates intuneKeys when present", () => {
    expect(() => assertDirectorySnapshot("EntraDevices", { id, deviceId, displayName: "Contoso PC", onPremisesSyncEnabled: null })).not.toThrow()
    expect(() => assertDirectorySnapshot("EntraDevices", { id, intuneKeys: { serialNumber: "S1", manufacturer: "Contoso", model: "Laptop 1" } })).not.toThrow()
    expect(() => assertDirectorySnapshot("EntraDevices", { id, intuneKeys: { serialNumber: "S1", imei: "1" } })).toThrow("outside its allowlist")
    expect(() => assertDirectorySnapshot("EntraDevices", { id, intuneKeys: { serialNumber: "0" } })).toThrow("Invalid directory device hardware keys")
    expect(() => assertDirectorySnapshot("EntraDevices", { id, intuneKeys: { serialNumber: " " } })).toThrow("Invalid directory device hardware keys")
  })
  it("joins on the Entra device ID without regard to case", async () => {
    const joined = await keys([managed(deviceId.toUpperCase(), " S1 ")])
    expect(attachIntuneKeys({ id, deviceId }, joined)).toEqual({ id, deviceId, intuneKeys: { serialNumber: "S1", manufacturer: "Contoso", model: "Laptop 1" } })
  })
  it("omits intuneKeys without a match, with an unusable serial, or when the hardware is ambiguous", async () => {
    const other = "00000000-0000-4000-8000-0000000000d2"
    expect(attachIntuneKeys({ id, deviceId }, await keys([managed(other, "S1")]))).toEqual({ id, deviceId })
    expect(attachIntuneKeys({ id }, await keys([managed(deviceId, "S1")]))).toEqual({ id })
    for (const serial of ["", "   ", "0", " 0 "]) expect(attachIntuneKeys({ id, deviceId }, await keys([managed(deviceId, serial)]))).toEqual({ id, deviceId })
    // The same serial, manufacturer and model on two managed devices, even across pages and in another case.
    const duplicate = await keys([managed(deviceId, "S1")], [managed(other, "s1", { manufacturer: "CONTOSO" })])
    expect(attachIntuneKeys({ id, deviceId }, duplicate)).toEqual({ id, deviceId })
    expect(attachIntuneKeys({ id, deviceId: other }, duplicate)).toEqual({ id, deviceId: other })
    // A different model with the same serial is a different machine.
    expect(attachIntuneKeys({ id, deviceId }, await keys([managed(deviceId, "S1")], [managed(other, "S1", { model: "Laptop 2" })]))).toMatchObject({ intuneKeys: { serialNumber: "S1" } })
    // Two managed devices for one Entra device cannot say which one is meant.
    expect(attachIntuneKeys({ id, deviceId }, await keys([managed(deviceId, "S1"), managed(deviceId, "S2")]))).toEqual({ id, deviceId })
  })
  it("recognizes placeholder serials, ignoring case and spacing", () => {
    const placeholders = [
      "Defaultstring", "DEFAULTSTRING", "Default string", "  Default   String ", "To be filled by O.E.M.", "to be filled  by o.e.m.", "System Serial Number",
      "Chassis Serial Number", "None", "N/A", "n/a", "Not Applicable", "Not Specified", "Invalid", "0123456789", "123456789",
      "", "   ", "0", "00000000", "1111111", "xxxxxxxx", "-", undefined, null, 12345,
    ]
    for (const value of placeholders) expect(isUsableSerial(value), String(value)).toBe(false)
    for (const value of ["S1", "PF2ABC12", "5CG1234XYZ", "0123456780", "Default string 7", "NA-1234", "12-34"]) expect(isUsableSerial(value), value).toBe(true)
  })
  it("omits intuneKeys for placeholder serials and keeps real ones", async () => {
    const other = "00000000-0000-4000-8000-0000000000d2"
    for (const serial of ["Defaultstring", "default string", "To Be Filled By O.E.M.", "None", "123456789"]) {
      expect(attachIntuneKeys({ id, deviceId }, await keys([managed(deviceId, serial)]))).toEqual({ id, deviceId })
    }
    // A placeholder on one device does not stop another device with a real serial from getting keys.
    const mixed = await keys([managed(deviceId, "Defaultstring"), managed(other, "S2")])
    expect(attachIntuneKeys({ id, deviceId }, mixed)).toEqual({ id, deviceId })
    expect(attachIntuneKeys({ id, deviceId: other }, mixed)).toMatchObject({ intuneKeys: { serialNumber: "S2" } })
  })
})

describe("device backup", () => {
  const entra = { services: () => ({ services: ["entra"] as const, areas: { entra: ["usersAndDevices"] } }) }
  const route = `/v1.0/${decodeURIComponent(listPath(devices))}`
  const managedRoute = "/v1.0/deviceManagement/managedDevices?$select=id,azureADDeviceId,serialNumber,manufacturer,model&$top=999"
  const listed = { value: [{ id, deviceId, displayName: "Contoso PC", physicalIds: ["[GID]:g:1", "[ZTDID]:a"] }] }
  async function run(managedAnswer: unknown) {
    const setup = fixture(scriptedGraph({ [route]: listed, [managedRoute]: managedAnswer as never }), entra)
    const job = await setup.run({ scope: only("EntraDevices") })
    const file = JSON.parse((await setup.store.get(setup.account, LARGE_BACKUP_CONTAINER, backupBlobName(`${job.backupFolder}/EntraDevices/${id}.json`))).data.toString())
    return { setup, job, file, warnings: (job.results?.notices ?? []).filter(notice => notice.level === "warning" && /managed devices/.test(notice.message)) }
  }
  it("selects id because Intune omits it from a $select without it and the list reader rejects entries without one", () => {
    expect(new URL(MANAGED_DEVICES_PATH).searchParams.get("$select")!.split(",")).toContain("id")
  })
  it("adds hardware keys read once from the managed devices", async () => {
    const { setup, file, warnings } = await run({ value: [managed(deviceId, "S1")] })
    expect(file).toMatchObject({ physicalIds: ["[ZTDID]:a"], intuneKeys: { serialNumber: "S1", manufacturer: "Contoso", model: "Laptop 1" } })
    expect(setup.requests.filter(request => request.path.includes("managedDevices"))).toHaveLength(1)
    expect(warnings).toHaveLength(0)
  })
  it("counts managed-device continuations against the Entra device request budget", async () => {
    const next = `${managedRoute}&$skiptoken=next`
    const setup = fixture(scriptedGraph({
      [route]: listed,
      [managedRoute]: { value: [managed(deviceId, "S1")], "@odata.nextLink": `https://graph.microsoft.com${next}` },
      [next]: { value: [] },
    }), entra)
    const original = devices.readBudget
    try {
      devices.readBudget = { durationMs: 120_000, maxRequests: 1 }
      const job = await setup.run({ scope: only("EntraDevices") })
      expect(setup.requests.filter(request => request.path.includes("managedDevices")).map(request => request.path)).toEqual([managedRoute])
      expect(job.log.join("\n")).toContain("Intune managed devices could not be read.")
    } finally {
      devices.readBudget = original
    }
  }, 30_000) // The budget wait takes seconds. A timeout would leave the lowered limit for the next test.
  it("succeeds with one warning and no intuneKeys when managed devices are refused", async () => {
    const { job, file, warnings } = await run(refusal(403, "Forbidden", "Contoso refused"))
    expect(job.status).not.toBe("Failed")
    expect(file).toMatchObject({ id, physicalIds: ["[ZTDID]:a"] })
    expect(file).not.toHaveProperty("intuneKeys")
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.message).toContain("DeviceManagementManagedDevices.Read.All")
  })
  it("also keeps the backup when the read fails another way", async () => {
    const { job, file, warnings } = await run(refusal(500, "Boom", "Contoso failed"))
    expect(job.status).not.toBe("Failed")
    expect(file).not.toHaveProperty("intuneKeys")
    expect(warnings).toHaveLength(1)
  })
})
