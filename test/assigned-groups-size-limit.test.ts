import { expect, it, vi } from "vitest"
import { BACKUP_ASSIGNED_GROUPS_FILE } from "../src/shared/constants"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { fixture, scriptedGraph } from "./helpers/backup-fixture"
import { assignedGroupRoutes, groupDetail, STATIC, staticGroup } from "./helpers/assigned-group-fixture"

vi.mock(import("../src/shared/constants"), async importOriginal => ({ ...await importOriginal(), MAX_BACKUP_ARCHIVE_BYTES: 8192 }))

it("omits an oversized assigned-groups file and its manifest entry", async () => {
  // Two bytes per character: over the limit in bytes, not in characters.
  const large = { ...staticGroup, description: "\u00e9".repeat(4096), members: undefined }
  const f = fixture(scriptedGraph({ ...assignedGroupRoutes(false, false), [groupDetail(STATIC)]: large }), { services: () => ({ services: ["intune"] }), concurrency: 1 })
  const excluded = INTUNE_TYPES.filter(type => !["Apps", "DeviceConfigurations"].includes(type.folder)).map(type => type.folder)
  const job = await f.run({ scope: { excluded } })
  expect(job).toMatchObject({ status: "Completed", failures: 0 })
  const metadata = await f.manifest(job)
  expect(metadata).toMatchObject({ Status: "Success", ItemCounts: { Apps: 1, DeviceConfigurations: 1 } })
  expect(metadata).not.toHaveProperty("AssignedGroups")
  expect(await f.files(job)).not.toContain(BACKUP_ASSIGNED_GROUPS_FILE)
  expect(job.results?.notices?.filter(notice => notice.level === "warning" && notice.message.includes("exceeded the size limit"))).toHaveLength(1)
})
