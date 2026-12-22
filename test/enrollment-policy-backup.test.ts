import { expect, it, vi } from "vitest"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { fixture, refusal, scriptedGraph } from "./helpers/backup-fixture"

vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

const policies = [
  ["MdmEnrollmentPolicies", "mobileDeviceManagementPolicies"],
  ["MamEnrollmentPolicies", "mobileAppManagementPolicies"],
] as const

it.each(policies)("%s reads only applicable groups and keeps the policy on an optional 404", async (folder, collection) => {
  const path = `/beta/policies/${collection}`
  const items = [
    { id: "none", displayName: "Contoso disabled", appliesTo: "none" },
    { id: "all", displayName: "Contoso all", appliesTo: "all" },
    { id: "selected", displayName: "Contoso selected", appliesTo: "selected" },
    { id: "missing", displayName: "Contoso missing groups", appliesTo: "selected" },
  ]
  const { run, file, requests } = fixture(scriptedGraph({
    [path]: { value: items },
    ...Object.fromEntries(items.map(item => [`${path}/${item.id}`, { value: item }])),
    [`${path}/selected/includedGroups`]: { value: [{ id: "b", displayName: "Contoso B" }, { id: "a" }], "@odata.nextLink": `https://graph.microsoft.com${path}/selected/includedGroups?$skiptoken=next` },
    [`${path}/selected/includedGroups?$skiptoken=next`]: { value: [{ id: "b" }, { id: "c" }] },
    [`${path}/missing/includedGroups`]: refusal(404, "NotFound", "Not Found"),
  }))
  const job = await run({ scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== folder).map(type => type.folder) } })
  expect(requests.map(request => request.path).filter(request => request.includes("/includedGroups")).sort()).toEqual([
    `${path}/missing/includedGroups`, `${path}/selected/includedGroups`, `${path}/selected/includedGroups?$skiptoken=next`,
  ])
  expect(await file(job, `${folder}/Contoso disabled.json`)).toMatchObject({ includedGroups: [] })
  expect(await file(job, `${folder}/Contoso all.json`)).toMatchObject({ includedGroups: [] })
  expect(await file(job, `${folder}/Contoso selected.json`)).toMatchObject({ includedGroups: ["a", "b", "c"] })
  const unread = await file(job, `${folder}/Contoso missing groups.json`)
  expect(unread).toMatchObject({ id: "missing" })
  expect(unread).not.toHaveProperty("includedGroups")
  expect(job.log.join("\n")).toContain("includedGroups could not be read")
})
