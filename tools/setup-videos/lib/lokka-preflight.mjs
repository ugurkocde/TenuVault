import { LiveGateError, normalizeGuid } from "./live-gate.mjs"

/** @import { GraphDependency, LokkaPreflightClient } from "../types.ts" */

const methods = new Set(["GET", "POST", "PATCH", "PUT", "DELETE"])

/**
 * The path is relative to Graph beta and is a declaration only.
 * @param {unknown} dependency
 * @returns {asserts dependency is GraphDependency}
 */
export function assertGraphDependency(dependency) {
  if (!dependency || typeof dependency !== "object" || !("apiVersion" in dependency) || dependency.apiVersion !== "beta") {
    throw new LiveGateError("GRAPH_BETA_REQUIRED", "Every planned Graph dependency must explicitly declare apiVersion beta.")
  }
  if (!("method" in dependency) || typeof dependency.method !== "string" || !methods.has(dependency.method)
      || !("path" in dependency) || typeof dependency.path !== "string"
      || !/^\/[A-Za-z][A-Za-z0-9/{}$.-]*$/.test(dependency.path) || dependency.path.includes("//")
      || dependency.path.split("/").some(part => part === "." || part === "..")
      || /^\/(?:beta|v1\.0)(?:\/|$)/i.test(dependency.path)) {
    throw new LiveGateError("GRAPH_DEPENDENCY_INVALID", "Graph dependencies need a supported method and an unversioned relative path.")
  }
}

/**
 * Inspect offline connection metadata and planned operation declarations.
 * The client exposes no Graph transport.
 * @param {{ client?: LokkaPreflightClient, dependencies: readonly unknown[],
 *   tenantIds: readonly string[], authorizeWrites?: boolean }} options
 */
export async function assertLokkaPreflight({ client, dependencies, tenantIds, authorizeWrites }) {
  for (const dependency of dependencies) {
    assertGraphDependency(dependency)
    if (dependency.method !== "GET" && authorizeWrites !== true) {
      throw new LiveGateError("LOKKA_WRITE_NOT_AUTHORIZED", "Lokka preflight requires explicit authorization for non-GET declarations.")
    }
  }

  let connection
  try {
    connection = await client?.inspectConnection()
  } catch {
    throw new LiveGateError("LOKKA_UNAVAILABLE", "The offline lab Lokka connection is unavailable.")
  }
  if (!connection || typeof connection !== "object") {
    throw new LiveGateError("LOKKA_UNAVAILABLE", "Provide offline lab Lokka connection metadata.")
  }

  const { name, environment, production, tenantIds: connectionTenants } =
    /** @type {Partial<Record<keyof import("../types.ts").LokkaConnection, unknown>>} */ (connection)
  if (environment !== "lab" || typeof name !== "string" || !name.trim()
      || /prod/i.test(name) || (production !== undefined && production !== false)) {
    throw new LiveGateError("LOKKA_NOT_LAB", "Lokka preflight requires a lab connection. Production connections are refused.")
  }
  if (!Array.isArray(connectionTenants) || !connectionTenants.length || !tenantIds.length) {
    throw new LiveGateError("LOKKA_TENANT_MISMATCH", "Lokka metadata must cover every observed tenant.")
  }
  const matchedTenants = new Set(connectionTenants.map(id => normalizeGuid(id, "Lokka tenant ID")))
  const observed = new Set(tenantIds.map(id => normalizeGuid(id, "Observed tenant ID")))
  if (matchedTenants.size !== observed.size || [...observed].some(id => !matchedTenants.has(id))) {
    throw new LiveGateError("LOKKA_TENANT_MISMATCH", "Lokka tenant IDs must match the observed tenants.")
  }
  return { labConnectionVerified: true, checkedDependencies: dependencies.length }
}
