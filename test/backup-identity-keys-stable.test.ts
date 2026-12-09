// No lab flag here: this is the stable build, which must back up devices exactly as before.
import { describe, expect, it } from "vitest"
import { ENTRA_DIRECTORY_TYPES as TYPES, assertDirectorySnapshot } from "../src/shared/intune/entra-directory"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { listPath, listSnapshot } from "../src/shared/intune/read"
import { LARGE_BACKUP_CONTAINER, backupBlobName } from "../src/shared/backup-storage"
import { fixture, scriptedGraph } from "./helpers/backup-fixture"

const devices = TYPES.find(type => type.folder === "EntraDevices")!
const id = "00000000-0000-4000-8000-000000000001"
const deviceId = "00000000-0000-4000-8000-0000000000d1"
const only = (...folders: string[]) => ({ excluded: INTUNE_TYPES.filter(type => !folders.includes(type.folder)).map(type => type.folder) })

describe("stable device backup", () => {
  it("keeps the devices list query and snapshot as they were", () => {
    expect(devices.listQuery).toBe("$top=999&$select=id,deviceId,displayName,accountEnabled,operatingSystem,operatingSystemVersion,trustType,profileType,isManaged,isCompliant,deviceOwnership,enrollmentType,registrationDateTime,onPremisesSyncEnabled")
    const snapshot = listSnapshot(devices, { id, deviceId, displayName: "Contoso PC", physicalIds: ["[ZTDID]:a"], intuneKeys: { serialNumber: "S1" } })
    expect(snapshot).toEqual({ id, deviceId, displayName: "Contoso PC" })
  })
  it("still imports a lab backup that holds the new device keys", () => {
    expect(() => assertDirectorySnapshot("EntraDevices", { id, physicalIds: ["[ZTDID]:a"], intuneKeys: { serialNumber: "S1", manufacturer: "Contoso", model: "Laptop 1" } })).not.toThrow()
    expect(() => assertDirectorySnapshot("EntraDevices", { id, physicalIds: ["[GID]:g:1"] })).toThrow("Invalid directory device identifier")
  })
  it("never reads managed devices", async () => {
    const route = `/v1.0/${decodeURIComponent(listPath(devices))}`
    const setup = fixture(scriptedGraph({ [route]: { value: [{ id, deviceId, displayName: "Contoso PC", physicalIds: ["[ZTDID]:a"] }] } }), { services: () => ({ services: ["entra"] as const, areas: { entra: ["usersAndDevices"] } }) })
    const job = await setup.run({ scope: only("EntraDevices") })
    const file = JSON.parse((await setup.store.get(setup.account, LARGE_BACKUP_CONTAINER, backupBlobName(`${job.backupFolder}/EntraDevices/${id}.json`))).data.toString())
    expect(file).toEqual({ id, deviceId, displayName: "Contoso PC" })
    expect(setup.requests.filter(request => request.path.includes("managedDevices"))).toHaveLength(0)
    expect(job.results?.notices.filter(notice => notice.level === "warning")).toEqual([])
  })
})
