vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

import { expect, it, vi } from "vitest"
import { graphPermissions, DEFAULT_SETUP_CHOICE } from "../src/shared/services/manifest"
import { servicePack } from "../src/shared/services/permission-packs"
import { directoryAdmission } from "../src/main/restore/directory-9a-io"
import * as matrix from "../src/shared/intune/restore-matrix"
import { typeForFolder, restoreCapability } from "../src/shared/intune/registry"
import type { GuardedStep } from "../src/main/restore/guarded-run"
it("requests only admitted directory operation scopes above each area's unchanged backup requirements", () => {
  const operations = { groups: ["Group.ReadWrite.All", "GroupMember.ReadWrite.All", "User.Read.All", "Application.Read.All", "Policy.Read.All", "RoleManagement.Read.Directory"], usersAndDevices: ["User.Create", "User.ReadUpdate.All", "User.ReadWrite.All", "Application.Read.All"] }
  for (const [area, permissions] of Object.entries(operations)) {
    const backup = graphPermissions({ entra: { access: "backup", areas: [area] } }, "delegated")
    const restore = graphPermissions({ entra: { access: "restore", areas: [area] } }, "delegated")
    for (const permission of permissions) expect(restore).toContain(permission)
    for (const forbidden of ["Organization.ReadWrite.All", "Directory.ReadWrite.All", "User.EnableDisableAccount.All", "User.Invite.All", "LicenseAssignment.ReadWrite.All", "RoleManagement.ReadWrite.Directory"]) expect(restore).not.toContain(forbidden)
    // Recycle restore is admitted for users only, and only the restore access asks for its scope.
    const recycle = area === "usersAndDevices"
    expect(backup).not.toContain("User.DeleteRestore.All")
    expect(restore.includes("User.DeleteRestore.All")).toBe(recycle)
    expect(servicePack("entra", "restore", [area]).scopes.includes("User.DeleteRestore.All")).toBe(recycle)
    expect(restore.includes("Directory.Read.All")).toBe(backup.includes("Directory.Read.All"))
    expect(graphPermissions({ entra: { access: "restore", areas: [area] } }, "application")).toEqual(graphPermissions({ entra: { access: "backup", areas: [area] } }, "application"))
  }
  expect(graphPermissions(DEFAULT_SETUP_CHOICE, "delegated")).not.toContain("User.Create")
})
it("keeps every unsupported directory action blocked at the final transport", () => {
  for (const [folder, actions] of [["Users", ["license", "invite"]], ["Groups", ["recycle"]]] as const) {
    expect(restoreCapability(typeForFolder(folder)!)).toBe("create")
    for (const action of actions) expect(directoryAdmission({ folder, directory: { action }, desired: {} } as GuardedStep)).toBeTruthy()
  }
  expect(directoryAdmission({ folder: "Users", directory: { action: "update" }, desired: { accountEnabled: true } } as unknown as GuardedStep)).toContain("Account activation")
  expect(directoryAdmission({ folder: "Groups", directory: { action: "update" }, desired: { description: null } } as unknown as GuardedStep)).toContain("Clearing a group description")
  expect(matrix.restoreMatrixRow("Groups")!.directoryRestore!.evidence).not.toHaveProperty("dynamic rule")
})

it("admits user recycle restore only with its lab evidence", () => {
  const recycle = { folder: "Users", directory: { action: "recycle" }, desired: {} } as GuardedStep
  const row = matrix.restoreMatrixRow("Users")!
  const contract = row.directoryRestore!
  expect(contract.evidence?.recycle).toEqual({ date: "2026-12-09", result: "round-trip-matched" })
  expect(directoryAdmission(recycle)).toBeUndefined()
  const evidence = { ...contract.evidence }
  delete evidence.recycle
  const lookup = vi.spyOn(matrix, "restoreMatrixRow").mockReturnValueOnce({ ...row, directoryRestore: { ...contract, evidence } })
  try { expect(directoryAdmission(recycle)).toBeTruthy() } finally { lookup.mockRestore() }
})
