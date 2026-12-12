import assert from "node:assert/strict"
import test from "node:test"

// Load the standalone recorder module without adding its Azure CLI code to the fixture typecheck.
const { findCaptureLeaks, recorderRoleAssignments } = await import(import.meta.resolve("../lib/azure-env.mjs"))

/** @typedef {{ roleDefinitionId: string, principalId: string, principalType: string, condition?: string, conditionVersion?: string }} RoleProperties */

const subscriptionId = "00000000-0000-4000-8000-000000000001"

test("capture audit returns finding kinds for unredacted text", () => {
  const maskTargets = {
    tenantName: "Example Recording Org",
    subscriptionId,
    verifiedDomains: ["capture.invalid"],
    domainPrefixes: ["sample", "dev", ""],
  }
  assert.deepEqual(findCaptureLeaks("EXAMPLE RECORDING ORG", maskTargets), ["mask-target"])
  assert.deepEqual(findCaptureLeaks(subscriptionId, maskTargets), ["mask-target"])
  assert.deepEqual(findCaptureLeaks("CAPTURE.INVALID", maskTargets), ["mask-target"])
  assert.deepEqual(findCaptureLeaks("(SAMPLE)", maskTargets), ["domain-prefix"])
  assert.deepEqual(findCaptureLeaks("example.onmicrosoft.com", maskTargets), ["metadata"])
  assert.deepEqual(findCaptureLeaks("operator@example.invalid", maskTargets), ["email"])
  assert.deepEqual(findCaptureLeaks("AccountKey=", maskTargets), ["secret"])
  assert.deepEqual(findCaptureLeaks("Contoso Demo admin@contoso.example dev resample sample2", maskTargets), [])
  assert.deepEqual(findCaptureLeaks(subscriptionId, {}), [])
})

test("temporary roles only delegate the two allowed roles to the admin group", () => {
  const principalId = "00000000-0000-4000-8000-000000000002"
  const groupId = "00000000-0000-4000-8000-000000000003"
  /** @type {Array<{ id: string, body: { properties: RoleProperties } }>} */
  const assignments = recorderRoleAssignments(subscriptionId, principalId, groupId)
  const scope = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization`
  const properties = assignments.map(({ body }) => body.properties)
  assert.deepEqual(properties.map(role => role.roleDefinitionId), [
    `${scope}/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c`,
    `${scope}/roleDefinitions/f58310d9-a9f6-439a-9e8d-f62e7b41a168`,
  ])
  assert.equal(new Set(assignments.map(({ id }) => id)).size, 2)
  for (const { id, body } of assignments) {
    assert.ok(id.startsWith(`${scope}/roleAssignments/`))
    assert.equal(body.properties.principalId, principalId)
    assert.equal(body.properties.principalType, "User")
  }
  assert.ok(!JSON.stringify(assignments).includes("8e3af657-a8ff-443c-a75c-2fe8c4bcb635"))
  assert.equal(properties[0].condition, undefined)
  assert.equal(properties[1].conditionVersion, "2.0")
  const condition = properties[1].condition ?? ""
  const allowedRoles = "{ba92f5b4-2d11-453d-a403-e96b0029c9fe, acdd72a7-3385-48ef-bd42-f606fba81ae7}"
  for (const [action, source] of [["write", "Request"], ["delete", "Resource"]]) {
    assert.ok(condition.includes(`ActionMatches{'Microsoft.Authorization/roleAssignments/${action}'}`))
    assert.ok(condition.includes(`@${source}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals ${allowedRoles}`))
    assert.ok(condition.includes(`@${source}[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${groupId}}`))
  }
  assert.throws(() => recorderRoleAssignments(subscriptionId, principalId, "invalid"), /group ID is invalid/)
})
