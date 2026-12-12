import { expect, it, vi } from "vitest"
import { restorePackForPath } from "../src/main/auth/connection-capabilities"
import { directoryRestoreUnfinished } from "../src/main/restore/directory-dispatch"
import { identityRestoreBlocker } from "../src/portal/lib/policies/identity-order"
import { DEVICE_REVIEW_FOLDER, DIRECTORY_REVIEW_FOLDERS } from "../src/shared/intune/directory-review-folders"
import { ENTRA_DIRECTORY_TYPES } from "../src/shared/intune/entra-directory"
import { expandedEntraScope, includesEntraFolder } from "../src/shared/intune/entra-scope"
import { OPTIONAL_PERMISSIONS } from "../src/shared/services/optional-permissions"

vi.mock("../src/main/restore/directory-dispatch", () => ({ directoryRestoreUnfinished: vi.fn() }))

it("limits Entra inventory, review and restore permissions when the lab flag is absent", () => {
  expect(expandedEntraScope).toBeFalsy()
  expect(includesEntraFolder("Groups")).toBe(true)
  expect(includesEntraFolder("Users")).toBe(false)
  expect(DIRECTORY_REVIEW_FOLDERS).not.toContain(DEVICE_REVIEW_FOLDER)
  expect(OPTIONAL_PERMISSIONS.map(permission => permission.id)).not.toContain("userRestore")
  expect(restorePackForPath("/groups/x")).toBe("entra-restore")
  expect(restorePackForPath("/users/x")).toBeUndefined()
})

it("skips the identity restore check", async () => {
  await expect(identityRestoreBlocker("tenant")).resolves.toBeUndefined()
  expect(directoryRestoreUnfinished).not.toHaveBeenCalled()
})

it("withholds hardware keys from the Entra device query and snapshot fields", () => {
  const device = ENTRA_DIRECTORY_TYPES.find(type => type.folder === DEVICE_REVIEW_FOLDER)!
  const selected = new URLSearchParams(device.listQuery).get("$select")?.split(",")
  expect(selected).toContain("id")
  for (const key of ["physicalIds", "intuneKeys"]) {
    expect(selected).not.toContain(key)
    expect(device.keep).not.toContain(key)
  }
})
