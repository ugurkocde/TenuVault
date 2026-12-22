import { expect, it } from "vitest"
import { notifiedStatus } from "../src/main/backup/scheduler"
import { fixture, scriptedGraph, jwt } from "./helpers/backup-fixture"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { BACKUP_ASSIGNED_GROUPS_FILE } from "../src/shared/constants"

it.each(["group", "members", "none"])(
  "protects the last membership snapshot when the next read failure is %s",
  async (loss) => {
    const group = "abcdef00-0000-4000-8000-000000000001"
    const policy = "abcdef00-0000-4000-8000-000000000002"
    const user = "abcdef00-0000-4000-8000-000000000003"
    const scope = {
      excluded: INTUNE_TYPES.filter((t) => t.folder !== "DeviceConfigurations").map((t) => t.folder),
    }
    let now = new Date("2026-09-01T12:00:00Z")
    let second = false
    const f = fixture(
      scriptedGraph({
        "/beta/deviceManagement/deviceConfigurations": { value: [{ id: policy, displayName: "Pilot" }] },
        ["/beta/deviceManagement/deviceConfigurations/" + policy + "?$expand=assignments"]: {
          id: policy,
          displayName: "Pilot",
          omaSettings: [],
          assignments: [
            {
              id: "assignment",
              target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group },
            },
          ],
        },
        ["/v1.0/groups/" +
        group +
        "?$select=id,displayName,description,mailNickname,securityEnabled,mailEnabled,groupTypes,membershipRule,membershipRuleProcessingState,onPremisesSyncEnabled"]:
          {
            id: group,
            displayName: "Pilot group",
            mailNickname: "pilot",
            groupTypes: [],
            securityEnabled: true,
            mailEnabled: false,
            description: null,
          },
        ["/v1.0/groups/" + group + "/members?$select=id&$top=999"]: () =>
          second && loss === "members"
            ? Response.json({ error: { code: "Forbidden", message: "Forbidden" } }, { status: 403 })
            : Response.json({ value: [{ id: user, "@odata.type": "#microsoft.graph.user" }] }),
      }),
      {
        services: () => ({ services: ["intune"] }),
        now: () => now,
        retentionDays: () => 30,
        getToken: async () =>
          jwt({
            scp:
              second && loss === "group"
                ? "DeviceManagementConfiguration.Read.All"
                : "DeviceManagementConfiguration.Read.All GroupMember.Read.All",
          }),
      },
    )
    const older = await f.run({ scope })
    now = new Date("2026-09-02T12:00:00Z")
    const first = await f.run({ scope })
    expect(first.status).toBe("Completed")
    expect((await f.file(first, BACKUP_ASSIGNED_GROUPS_FILE))?.groups[group].members).toEqual([
      { id: user, type: "user" },
    ])
    now = new Date("2026-11-02T12:00:00Z")
    second = true
    const latest = await f.run({ scope })
    expect(latest.status).toBe("Completed")
    const replacement = await f.file(latest, BACKUP_ASSIGNED_GROUPS_FILE)
    if (loss === "members") expect(replacement?.groups[group].membersIncomplete).toBe(true)
    if (loss === "group") expect(replacement).toBeUndefined()
    // A single unreadable group must not suspend cleanup of every older copy.
    expect(await f.files(older)).toEqual([])
    const oldFiles = await f.files(first)
    expect(notifiedStatus(latest)).toBe(loss === "none" ? "Success" : "CompletedWithWarnings")
    expect(latest.results?.assignedGroupsIncomplete).toBe(loss === "none" ? undefined : true)
    if (loss === "none") expect(oldFiles).toEqual([])
    else {
      expect(oldFiles, latest.log.slice(-3).join("\n")).toContain(BACKUP_ASSIGNED_GROUPS_FILE)
      expect(latest.results?.warnings).toBeGreaterThan(0)
      expect(latest.failures).toBe(0)
      now = new Date("2026-12-10T12:00:00Z")
      expect(notifiedStatus(await f.run({ scope }))).toBe("CompletedWithWarnings")
      expect(await f.files(first)).toContain(BACKUP_ASSIGNED_GROUPS_FILE)
      // A verified, complete replacement lets retention release the protected copy.
      now = new Date("2026-12-11T12:00:00Z")
      second = false
      expect(notifiedStatus(await f.run({ scope }))).toBe("Success")
      expect(await f.files(first)).toEqual([])
    }
  },
)
