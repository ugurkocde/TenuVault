import { describe, expect, it } from "vitest"
import { DirectoryRestoreService } from "../src/main/restore/directory-service"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { DEFERRED_RESTORE_MESSAGE, DIRECTORY_REVIEW_FOLDERS } from "../src/shared/intune/directory-review-folders"
import { backupOnlyRestoreMessage } from "../src/shared/intune/restore-availability"

/** This file never enables the lab scope flag. */
describe("device review outside the lab scope", () => {
  it("is not a reviewable folder, and the service refuses it", async () => {
    expect(DIRECTORY_REVIEW_FOLDERS).not.toContain("EntraDevices")
    expect(backupOnlyRestoreMessage("EntraDevices")).toBe(DEFERRED_RESTORE_MESSAGE)
    const data = new Map<string, string>()
    const store = { partitioned: true as const, keys: () => [...data.keys()], get: (key: string) => data.get(key) ?? null, set: (key: string, value: string) => { data.set(key, value) }, delete: (key: string) => { data.delete(key) } }
    const unreachable = async () => { throw new Error("A refused review never connects.") }
    const service = new DirectoryRestoreService(store, new RecoveryAccounts(store), unreachable, unreachable)
    const id = "00000000-0000-4000-8000-000000000010"
    await expect(service.prepare("00000000-0000-4000-8000-000000000001", { path: `backup/EntraDevices/${id}.json`, snapshot: { id }, origin: "restore" }, { stage: "object", exactMembers: false, exactOwners: false }, async () => ({}))).rejects.toThrow(DEFERRED_RESTORE_MESSAGE)
  })
})
