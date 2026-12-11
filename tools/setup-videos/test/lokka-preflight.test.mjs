import assert from "node:assert/strict"
import test from "node:test"
import { assertGraphDependency, assertLokkaPreflight } from "../lib/lokka-preflight.mjs"

/** @import { GraphDependency } from "../types.ts" */

const tenant = "00000000-0000-0000-0000-000000000001"
const otherTenant = "00000000-0000-0000-0000-000000000002"
const connection = { name: "Lokka Lab", environment: "lab", tenantIds: [tenant] }
/** @type {GraphDependency} */
const read = { method: "GET", path: "/deviceManagement/configurationPolicies/{policyId}", apiVersion: "beta" }
const options = { dependencies: [read], tenantIds: [tenant] }

/** @param {unknown} [data] */
function offlineClient(data = connection) {
  return { inspectConnection: async () => data }
}

test("lab Lokka preflight checks explicitly beta Graph dependencies with offline metadata", async () => {
  assert.deepEqual(await assertLokkaPreflight({ ...options, client: offlineClient() }), {
    labConnectionVerified: true, checkedDependencies: 1,
  })
  await assertLokkaPreflight({
    ...options, tenantIds: [tenant, otherTenant],
    client: offlineClient({ ...connection, tenantIds: [otherTenant, tenant] }),
  })
  for (const apiVersion of [undefined, "v1.0", "Beta"]) {
    await assert.rejects(assertLokkaPreflight({
      ...options, dependencies: [{ ...read, apiVersion }], client: offlineClient(),
    }), { code: "GRAPH_BETA_REQUIRED" })
  }
  for (const path of ["/beta/organization", "/v1.0/organization", "/organization/../users", "//organization"]) {
    assert.throws(() => assertGraphDependency({ ...read, path }), { code: "GRAPH_DEPENDENCY_INVALID" })
  }
})

test("unavailable, production, mislabeled, and cross-tenant inputs are refused", async () => {
  for (const client of [undefined, offlineClient(null), { inspectConnection: async () => { throw new Error("Offline") } }]) {
    await assert.rejects(assertLokkaPreflight({ ...options, client }), { code: "LOKKA_UNAVAILABLE" })
  }
  for (const data of [
    { ...connection, name: "Lokka Production" }, { ...connection, name: "LokkaProd" },
    { ...connection, production: true }, { ...connection, environment: "production" },
    { ...connection, environment: undefined }, { ...connection, name: " " },
  ]) {
    await assert.rejects(assertLokkaPreflight({ ...options, client: offlineClient(data) }), { code: "LOKKA_NOT_LAB" })
  }
  for (const tenantIds of [[], [otherTenant], [tenant, otherTenant]]) {
    await assert.rejects(assertLokkaPreflight({ ...options, client: offlineClient({ ...connection, tenantIds }) }), {
      code: "LOKKA_TENANT_MISMATCH",
    })
  }
  await assert.rejects(assertLokkaPreflight({
    ...options, tenantIds: [tenant, otherTenant], client: offlineClient(),
  }), { code: "LOKKA_TENANT_MISMATCH" })
})

test("non-GET declarations require explicit authorization before inspecting the connection", async () => {
  let inspections = 0
  const client = { inspectConnection: async () => { inspections++; return connection } }
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    const dependency = { ...read, method }
    await assert.rejects(assertLokkaPreflight({ ...options, client, dependencies: [dependency] }), {
      code: "LOKKA_WRITE_NOT_AUTHORIZED",
    })
    await assertLokkaPreflight({ ...options, client, dependencies: [dependency], authorizeWrites: true })
  }
  assert.equal(inspections, 4)
})
