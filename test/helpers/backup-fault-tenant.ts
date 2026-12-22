import { testType, type GraphRoute } from "./backup-fixture"

export const FAULT_TEST_TYPES = [
  testType("AdministrativeUnits", "directory/administrativeUnits", { extras: [{ property: "members", path: (id) => `directory/administrativeUnits/${id}/members?$select=id`, ids: true }] }),
  testType("TokenLifetimePolicies", "policies/tokenLifetimePolicies", { listOnly: true }),
  testType("AuthenticationContexts", "identity/conditionalAccess/authenticationContextClassReferences", { listOnly: true }),
  testType("TermsOfUseAgreements", "identityGovernance/termsOfUse/agreements", { listOnly: true }),
]

export const administrativeUnits = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `au${index + 1}`, displayName: `Unit ${index + 1}` }))

export function faultTestRoutes(units: ReturnType<typeof administrativeUnits>) {
  return {
    "/beta/deviceManagement/deviceCompliancePolicies": { value: [{ id: "cp1", displayName: "Compliance" }] },
    "/beta/deviceManagement/deviceCompliancePolicies/cp1?$expand=scheduledActionsForRule($expand=scheduledActionConfigurations),assignments": { id: "cp1", displayName: "Compliance", scheduledActionsForRule: [], assignments: [] },
    "/beta/deviceManagement/deviceCategories": { value: [{ id: "cat1", displayName: "Kiosk" }] },
    "/beta/deviceManagement/deviceCategories/cat1": { id: "cat1", displayName: "Kiosk" },
    "/beta/directory/administrativeUnits": { value: units },
    ...Object.fromEntries(units.flatMap((unit) => [
      [`/beta/directory/administrativeUnits/${unit.id}`, unit],
      [`/beta/directory/administrativeUnits/${unit.id}/members?$select=id`, { value: [{ id: "m1" }] }],
    ])),
    "/beta/policies/tokenLifetimePolicies": { value: [{ id: "tl1", displayName: "Lifetime" }] },
    "/beta/identity/conditionalAccess/authenticationContextClassReferences": { value: [{ id: "ss1", displayName: "MFA" }] },
    "/beta/identityGovernance/termsOfUse/agreements": { value: [{ id: "dr1", displayName: "Rule" }] },
  } satisfies Record<string, GraphRoute>
}
