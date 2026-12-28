import { describe, expect, it, vi } from "vitest"
import JSZip from "jszip"
import { collectEntra } from "../src/main/documentation/live-entra"
import { renderLiveDocument } from "../src/main/documentation/live-render"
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
  it("distinguishes built-in scopes from individual targets in PDF and Word without revealing target IDs", async () => {
    const source = reader({
      "policies/crossTenantAccessPolicy/partners": [{
        tenantId: groupId, b2bCollaborationInbound: {
          usersAndGroups: { accessType: "blocked", targets: [{ target: "AllUsers" }] },
          applications: { accessType: "allowed", targets: [{ target: "AllApplications" }] },
        }, b2bDirectConnectInbound: {
          usersAndGroups: { accessType: "blocked", targets: [{ target: "CANARY" }] },
          applications: { accessType: "allowed", targets: [{ target: "Office365" }, { target: "CANARY" }] },
        },
      }],
    })
    const get = source.get
    source.get = async (path, opts) => path === "policies/authenticationMethodsPolicy"
      ? { authenticationMethodConfigurations: [{ id: "Sms", state: "enabled", includeTargets: [{ id: "all_users" }], excludeTargets: [{ id: "CANARY" }] }] }
      : get(path, opts)
    const sections = (await collectEntra(source)).filter(s => ["CrossTenantAccessPartners", "AuthenticationMethodsPolicy"].includes(s.folder))
    expect(Object.fromEntries(sections.flatMap(s => s.items[0]!.fields.map(f => [f.label, f.value])))).toMatchObject({
      "Inbound collaboration identity targets (count)": "1 · All users",
      "Inbound collaboration application targets (count)": "1 · All applications",
      "Inbound direct connect identity targets (count)": "1",
      "Inbound direct connect application targets (count)": "2 · Office 365",
      "Sms · Included targets": "1 · All users",
      "Sms · Excluded targets": "1",
    })
    const doc = { tenantId: "tenant", tenantName: "Sample", collectedAt: "now", generatedAt: "now",
      sections: sections.map(s => ({ ...s, workload: "entra" as const })) }
    let html = ""
    await renderLiveDocument(doc, "pdf", undefined, source.signal, async markup => { html = markup; return Buffer.from("%PDF-test") })
    const word = await JSZip.loadAsync(await renderLiveDocument(doc, "docx", undefined, source.signal))
    for (const body of [html, await word.file("word/document.xml")!.async("string")]) {
      for (const scope of ["1 · All users", "1 · All applications", "2 · Office 365"]) expect(body).toContain(scope)
      expect(body).not.toContain("CANARY")
    }
  })

  it("reports cross-tenant access, target counts and consent without exporting target values", async () => {
    const allow = { accessType: "allowed", targets: [{ target: "CANARY" }] }
    const block = { accessType: "blocked", targets: [] }
    const settings = {
      b2bCollaborationInbound: { usersAndGroups: allow, applications: block },
      b2bCollaborationOutbound: { usersAndGroups: block, applications: allow },
      b2bDirectConnectInbound: { usersAndGroups: block, applications: allow },
      b2bDirectConnectOutbound: { usersAndGroups: allow, applications: block },
      tenantRestrictions: { usersAndGroups: allow, applications: block, devices: { rule: "CANARY" } },
    }
    const source = reader({
      "policies/crossTenantAccessPolicy/partners": [{
        tenantId: groupId, ...settings, automaticUserConsentSettings: { inboundAllowed: true, outboundAllowed: false },
      }],
    })
    const get = source.get
    source.get = async (path, opts) => path === "policies/crossTenantAccessPolicy/default"
      ? { ...settings, automaticUserConsentSettings: { inboundAllowed: false, outboundAllowed: true } }
      : get(path, opts)
    const sections = await collectEntra(source)
    for (const folder of ["CrossTenantAccessDefault", "CrossTenantAccessPartners"]) {
      const section = sections.find(s => s.folder === folder)!
      const partner = folder === "CrossTenantAccessPartners"
      expect(section.status).toBe("complete")
      expect(Object.fromEntries(section.items[0]!.fields.map(f => [f.label, f.value]))).toMatchObject({
        "Inbound automatic user consent": partner ? "Yes" : "No",
        "Outbound automatic user consent": partner ? "No" : "Yes",
        "Inbound collaboration identity targets (count)": "1",
        "Outbound collaboration application targets (count)": "1",
        "Inbound direct connect applications": "allowed",
        "Inbound direct connect application targets (count)": "1",
        "Outbound direct connect applications": "blocked",
        "Outbound direct connect application targets (count)": "0",
        "Tenant restriction identities": "allowed",
        "Tenant restriction identity targets (count)": "1",
        "Tenant restriction applications": "blocked",
        "Tenant restriction application targets (count)": "0",
      })
      expect(JSON.stringify(section)).not.toContain("CANARY")
    }
  })

  it("shows allowed method combinations and the number of restrictions without exposing restriction values", async () => {
    const sections = await collectEntra(reader({
      "identity/conditionalAccess/authenticationStrength/policies": [{
        id: "strength", displayName: "Restricted security keys", allowedCombinations: ["fido2", "password,qrCodePin"],
        "combinationConfigurations@odata.context": "CANARY", combinationConfigurations: [{ allowedAAGUIDs: ["CANARY"] }],
      }],
    }))
    const section = sections.find(s => s.folder === "AuthenticationStrengths")!
    expect(section.status).toBe("complete")
    expect(section.items[0]!.fields).toEqual(expect.arrayContaining([
      { label: "Allowed combination", value: "FIDO2" }, expect.objectContaining({ label: "Combination restrictions (count)", value: "1" }),
    ]))
    expect(JSON.stringify(section)).not.toContain("CANARY")
  })

  it("flags missing or empty live methods and absent restrictions on both strength and policy", async () => {
    const strengths: Item[] = [
      { id: "s" }, { id: "s", allowedCombinations: [], combinationConfigurations: [] }, { id: "s", allowedCombinations: ["fido2"] },
    ]
    for (const strength of strengths) {
      const sections = await collectEntra(reader({
        "identity/conditionalAccess/authenticationStrength/policies": [strength],
        "identity/conditionalAccess/policies": [{
          id: "p", state: "enabled", grantControls: { operator: "OR", authenticationStrength: strength },
          conditions: { users: { includeUsers: ["All"] }, applications: { includeApplications: ["All"] } },
        }],
      }))
      for (const folder of ["AuthenticationStrengths", "ConditionalAccessPolicies"]) {
        const section = sections.find(s => s.folder === folder)!
        expect(section.status).toBe("partial")
        expect(section.items[0]?.fields).toContainEqual({ label: "Authentication strength details", value: "Not fully captured", coverage: true })
      }
    }
  })

  it("requests beta Conditional Access controls and carries them and targeted role names into both exports", async () => {
    const role = "29232cdf-9323-42fd-ade2-1d097af3e4de"
    const source = reader({
      "identity/conditionalAccess/policies": [{
        id: "ca", displayName: "Protect sessions", state: "enabled",
        conditions: { users: { includeRoles: [role] }, applications: { includeApplications: ["All"] }, agentIdRiskLevels: ["high"] },
        grantControls: { operator: "OR", builtInControls: ["mfa"] },
        sessionControls: {
          secureSignInSession: { isEnabled: true }, continuousAccessEvaluation: { mode: "strictLocation" },
          globalSecureAccessFilteringProfile: { isEnabled: true, profileId: groupId },
        },
      }],
      "roleManagement/directory/roleDefinitions": [
        { id: "directory-object", templateId: role, displayName: "Exchange Administrator", isBuiltIn: true },
        { id: role, displayName: "CANARY", isBuiltIn: false },
      ],
    })
    const ca = (await collectEntra(source)).find(s => s.folder === "ConditionalAccessPolicies")!
    expect(source.list).toHaveBeenCalledWith("identity/conditionalAccess/policies", {
      version: "beta", headers: { Prefer: "include-unknown-enum-members" },
    })
    expect(vi.mocked(source.list).mock.calls.filter(([path]) => path.startsWith("roleManagement/directory/roleDefinitions"))).toHaveLength(1)
    expect(ca.status).toBe("complete")
    const doc = { tenantId: "tenant", tenantName: "Sample", collectedAt: "now", generatedAt: "now",
      sections: [{ ...ca, workload: "entra" as const }] }
    let html = ""
    await renderLiveDocument(doc, "pdf", undefined, source.signal, async markup => { html = markup; return Buffer.from("%PDF-test") })
    const word = await JSZip.loadAsync(await renderLiveDocument(doc, "docx", undefined, source.signal))
    for (const body of [html, await word.file("word/document.xml")!.async("string")]) {
      for (const text of ["Exchange Administrator", role, "Secure sign in session", "strictLocation", "high", groupId]) expect(body).toContain(text)
      expect(body).not.toContain("CANARY")
    }
  })

  it("documents authentication methods and guest and user permissions without any raw target data", async () => {
    const source = reader()
    const get = source.get
    source.get = vi.fn<LiveReader["get"]>(async (path, opts): Promise<Item> => {
      if (path === "policies/authenticationMethodsPolicy") return {
        policyMigrationState: "migrationComplete", authenticationMethodConfigurations: [
          { id: "Fido2", state: "enabled", includeTargets: [{ id: "CANARY" }], excludeTargets: [], extra: "CANARY" },
          { id: "Sms", state: "disabled" },
        ],
      }
      if (path === "policies/authorizationPolicy") return {
        allowInvitesFrom: "adminsAndGuestInviters", allowedToUseSSPR: true, description: "CANARY",
        defaultUserRolePermissions: { allowedToCreateApps: false, allowedToReadOtherUsers: true, permissionGrantPoliciesAssigned: ["CANARY"] },
      }
      return get(path, opts)
    })
    const sections = await collectEntra(source)
    expect(source.get).toHaveBeenCalledWith("policies/authorizationPolicy", { version: "v1.0" })
    const fields = (folder: string) => {
      const section = sections.find(s => s.folder === folder)!
      expect(section.status).toBe("complete")
      return Object.fromEntries(section.items[0]!.fields.map(f => [f.label, f.value]))
    }
    expect(fields("AuthenticationMethodsPolicy")).toMatchObject({ Fido2: "enabled", Sms: "disabled", "Fido2 · Included targets": "1" })
    expect(fields("AuthorizationPolicy")).toMatchObject({ "Who can invite guests": "adminsAndGuestInviters", "Users can register applications": "No" })
    expect(JSON.stringify(sections)).not.toContain("CANARY")
  })

  it("flags missing method and permission details and distinguishes denied policy reads", async () => {
    const source = reader()
    for (const section of (await collectEntra(source)).filter(s => ["AuthenticationMethodsPolicy", "AuthorizationPolicy"].includes(s.folder)))
      expect(section.status).toBe("partial")
    source.get = async () => { throw denied }
    const deniedSections = (await collectEntra(source)).filter(s => ["AuthenticationMethodsPolicy", "AuthorizationPolicy"].includes(s.folder))
    expect(deniedSections).toHaveLength(2)
    for (const section of deniedSections) expect(section).toMatchObject({ status: "unavailable", items: [] })
  })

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
    const events = vi.mocked(source.progress).mock.calls.flat()
    expect(new Set(events.map(e => e.label))).toEqual(new Set(sections.map(s => s.label)))
    expect(events.every(e => e.total === sections.length)).toBe(true)
    expect([...new Set(events.map(e => e.completed))]).toEqual(Array.from({ length: sections.length + 1 }, (_, i) => i))
    expect(JSON.stringify(events)).not.toContain("CANARY")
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

  it("uses the default role assignment scope fields without requesting an unsupported $select", async () => {
    const path = "roleManagement/directory/roleAssignments"
    const source = reader({
      [path]: [{ roleDefinitionId: "role", principalId: "principal", appScopeId: "/applications/example", extra: "CANARY" }],
      "roleManagement/directory/roleDefinitions": [{ id: "role", displayName: "Operator" }],
    })
    const result = (await collectEntra(source)).find(s => s.folder === "DirectoryRoleAssignments")
    expect(source.list).toHaveBeenCalledWith(path, expect.anything())
    expect(result).toMatchObject({ status: "complete", items: [{ assignments: ["principal · /applications/example"] }] })
    expect(JSON.stringify(result)).not.toContain("CANARY")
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

  it("reports the remaining active worker when later sections finish first", async () => {
    const source = reader({ "identity/conditionalAccess/namedLocations": denied })
    const list = source.list
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    source.list = async (path, options) => {
      if (path === "identity/conditionalAccess/policies") await blocked
      return list(path, options)
    }
    const events: Parameters<LiveReader["progress"]>[0][] = []
    source.progress = event => {
      events.push(event)
      if (event.completed === event.total - 1) release()
    }
    const sections = await collectEntra(source)
    expect(sections.some(s => s.status === "unavailable")).toBe(true)
    expect(events.slice(-2)).toEqual([sections.length - 1, sections.length].map(completed => ({
      label: "Conditional Access policies", completed, total: sections.length,
    })))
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
