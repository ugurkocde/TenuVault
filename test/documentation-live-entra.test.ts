import { describe, expect, it, vi } from "vitest"
import { collectEntra } from "../src/main/documentation/live-entra"
import type { LiveReader } from "../src/main/documentation/live-reader"
import type { Item } from "../src/shared/intune/registry"

const groupId = "11111111-2222-3333-4444-555555555555"
const graphId = "00000003-0000-0000-c000-000000000000"
const denied = Object.assign(Error("Bearer CANARY"), { status: 403 })
function reader(data: Record<string, Item[] | Error> = {}): LiveReader {
  return {
    tenantId: "tenant", signal: new AbortController().signal, progress: vi.fn(),
    get: vi.fn(async () => ({ isEnabled: false, inboundTrust: { isMfaAccepted: false }, appRoles: [{ id: "p", value: "Group.Read.All" }] })),
    list: vi.fn(async (path: string) => {
      const rows = data[path.split("?")[0]!]
      if (rows instanceof Error) throw rows
      return rows ?? []
    }),
  }
}

describe("live Entra configuration", () => {
  it("resolves current Conditional Access group exclusions and reports progress without enumerating people or devices", async () => {
    const source = reader({
      "identity/conditionalAccess/policies": [{
        id: "ca", displayName: "Require MFA", state: "enabledForReportingButNotEnforced",
        conditions: { users: { includeUsers: ["All"], excludeGroups: [groupId] }, applications: { includeApplications: ["All"] } },
        grantControls: { operator: "OR", builtInControls: ["mfa"] },
      }],
      groups: [{ id: groupId, displayName: "Emergency access", members: ["CANARY"] }],
    })
    const sections = await collectEntra(source)
    const ca = sections.find(s => s.folder === "ConditionalAccessPolicies")!
    expect(ca.status).toBe("complete")
    expect(ca.items[0]?.fields.map(f => f.value)).toEqual(expect.arrayContaining(["Report-only", "mfa"]))
    expect(ca.items[0]?.assignments).toContainEqual(expect.stringMatching(/exclude groups.*Emergency access/i))
    expect(JSON.stringify(sections)).not.toContain("CANARY")
    expect(new Set(sections.map(s => s.folder)).size).toBe(sections.length)
    expect(vi.mocked(source.progress).mock.calls.flat().sort()).toEqual(sections.map(s => s.label).sort())
    const paths = [...vi.mocked(source.list).mock.calls, ...vi.mocked(source.get).mock.calls].map(([path]) => path)
    expect(paths.filter(path => path.startsWith("groups?"))).toHaveLength(2)
    expect(paths).toContainEqual(expect.stringContaining("id in ('" + groupId + "')"))
    expect(paths.some(path => /^(users|devices|\/)|:\/\/|credential|\/members/i.test(path))).toBe(false)
  })

  it("keeps configured services, names requested Graph permissions and withholds raw content", async () => {
    const ms = { appOwnerOrganizationId: "f8cdef31-a31e-4b4a-93e4-5f571e91255a", accountEnabled: true, appRoleAssignmentRequired: false }
    const sections = await collectEntra(reader({
      applications: [{
        id: "app", displayName: "Portal", passwordCredentials: [{ secretText: "CANARY" }], notes: "CANARY",
        web: { redirectUris: ["https://example.com/CANARY"], implicitGrantSettings: { enableIdTokenIssuance: false } },
        requiredResourceAccess: [{ resourceAppId: graphId, resourceAccess: [{ type: "Role", id: "p" }] }],
      }],
      servicePrincipals: [{ ...ms, id: "default" }, { ...ms, id: "changed", accountEnabled: false }, { id: "third-party" }],
      "policies/tokenLifetimePolicies": [{ id: "policy", definition: ["CANARY"] }],
      "policies/claimsMappingPolicies": [{ id: "mapping", definition: "CANARY", displayName: "Bearer CANARY" }],
      "identityGovernance/termsOfUse/agreements": [{ id: "terms", files: [{ data: "CANARY" }], isViewingBeforeAcceptanceRequired: true }],
    }))
    expect(JSON.stringify(sections)).not.toContain("CANARY")
    expect(sections.find(s => s.folder === "EnterpriseApplications")?.items.map(i => i.id)).toEqual(["changed", "third-party"])
    expect(sections.find(s => s.folder === "AppRegistrations")?.items[0]?.fields.map(f => f.value))
      .toEqual(expect.arrayContaining(["No", "1", "Group.Read.All"]))
    expect(sections.find(s => s.folder === "ClaimsMappingPolicies")?.status).toBe("partial")
  })

  it("distinguishes empty, refused and partial reads, retaining role IDs and successful PIM results", async () => {
    const source = reader({
      "roleManagement/directory/roleAssignments": [{ roleDefinitionId: "role", principalId: "principal", directoryScopeId: "/" }],
      "roleManagement/directory/roleDefinitions": denied,
      "identityGovernance/accessReviews/definitions": denied,
      groups: [{ id: groupId, isAssignableToRole: true }, { id: "00000000-0000-0000-0000-000000000001", isAssignableToRole: true }],
    })
    const list = source.list
    source.list = async (path, options) => {
      if (!path.includes("/group/assignmentSchedules")) return list(path, options)
      expect(options?.headers?.["Accept-Language"]).toBe("en-US")
      if (!path.includes(groupId)) throw denied
      return [{ id: "schedule", groupId, accessId: "owner", scheduleInfo: { expiration: { type: "noExpiration" } } }]
    }
    const sections = await collectEntra(source)
    const find = (folder: string) => sections.find(s => s.folder === folder)
    expect(find("AccessReviews")).toMatchObject({ status: "unavailable", warnings: ["Access denied by Microsoft Graph."], items: [] })
    expect(find("AccessPackages")).toMatchObject({ status: "complete", warnings: [], items: [] })
    expect(find("DirectoryRoleAssignments")).toMatchObject({ status: "partial", items: [{ id: "role", assignments: ["principal · Tenant"] }] })
    expect(find("PimGroupAssignmentSchedules")).toMatchObject({ status: "partial", items: [{ id: "schedule" }] })
    expect(JSON.stringify(sections)).not.toContain("CANARY")
  })

  it("keeps excluded group IDs and app permission IDs when name resolution is denied", async () => {
    const source = reader({
      "identity/conditionalAccess/policies": [{
        id: "ca", displayName: "Policy", state: "enabled",
        conditions: { users: { includeUsers: ["All"], excludeGroups: [groupId] }, applications: { includeApplications: ["All"] } },
        grantControls: { operator: "OR", builtInControls: ["mfa"] },
      }],
      applications: [{ id: "portal", requiredResourceAccess: [{ resourceAppId: graphId, resourceAccess: [{ id: "permission", type: "Scope" }] }] }],
      groups: denied,
    })
    source.get = async () => { throw denied }
    const sections = await collectEntra(source)
    const ca = sections.find(s => s.folder === "ConditionalAccessPolicies")!
    expect(ca.status).toBe("partial")
    expect(ca.items[0]?.assignments).toContainEqual(expect.stringContaining(groupId))
    expect(sections.find(s => s.folder === "AppRegistrations")?.items[0]?.fields)
      .toContainEqual({ label: "Microsoft Graph · Delegated", value: "permission" })
  })

  it("bounds requests and propagates cancellation without starting later sections", async () => {
    const source = reader()
    const controller = new AbortController()
    let active = 0
    let peak = 0
    const list = async () => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      controller.abort()
      throw denied
    }
    await expect(collectEntra({ ...source, signal: controller.signal, list })).rejects.toMatchObject({ name: "AbortError" })
    expect(peak).toBeLessThanOrEqual(3)
    expect(source.progress).toHaveBeenCalledTimes(3)
  })
})
