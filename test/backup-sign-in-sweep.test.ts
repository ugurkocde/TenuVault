import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { assignedGroupMembersPath, assignedGroupRoutes, DYNAMIC, groupDetail, STATIC } from "./helpers/assigned-group-fixture"
import { administrativeUnits, FAULT_TEST_TYPES, faultTestRoutes } from "./helpers/backup-fault-tenant"
import { fixture, refusal, registerTestTypes, scriptedGraph } from "./helpers/backup-fixture"

vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

let unregister: () => void
beforeAll(() => {
  unregister = registerTestTypes(FAULT_TEST_TYPES)
})
afterAll(() => unregister())

it("fails the backup when any Graph read reports an ended sign-in", { timeout: 20_000 }, async () => {
  const routes = { ...faultTestRoutes(administrativeUnits(1)), ...assignedGroupRoutes() }
  const baseline = fixture(scriptedGraph(routes), { concurrency: 1 })
  const job = await baseline.run()
  expect(job, job.log.join("\n")).toMatchObject({ status: "Completed", failures: 0 })

  const paths = [...new Set(baseline.requests.map(({ path }) => path))].sort()
  expect(paths).toEqual(expect.arrayContaining([
    "/beta/directory/administrativeUnits/au1/members?$select=id",
    groupDetail(STATIC),
    groupDetail(DYNAMIC),
    assignedGroupMembersPath,
    `${assignedGroupMembersPath}&$skiptoken=next`,
  ]))

  const expired = refusal(401, "InvalidAuthenticationToken", "Access token has expired or is not yet valid.")
  for (const path of paths) {
    const attempt = fixture(scriptedGraph({ ...routes, [path]: expired }), { concurrency: 1 })
    const failed = await attempt.run()
    expect.soft(attempt.requests.some((request) => request.path === path), `Did not request ${path}`).toBe(true)
    expect.soft(failed.status, `Backup status after an expired token at ${path}`).toBe("Failed")
    expect.soft(failed.exception, `Backup error after an expired token at ${path}`).toBe("Microsoft Graph authentication failed (HTTP 401).")
  }
})
