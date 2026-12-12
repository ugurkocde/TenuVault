import { loadManualBackupFixture } from "./manual-backup.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureRequest} request @returns {Record<string, unknown>} */
function postBody(request) {
  if (request.method !== "POST" || !request.body) throw new Error("Expected an offline fixture POST request.")
  return JSON.parse(new TextDecoder().decode(request.body))
}

/** @typedef {(handlers: FixtureHandlers, readPost: typeof postBody) => void} FixtureCustomizer */

/**
 * The installer runs in the isolated Electron main process. The customizer
 * must be self-contained because the host receives its source, not a closure.
 * @param {string} hash
 * @param {FixtureCustomizer} customize
 * @param {{demoIdentity?: boolean, prepare?: FixtureCustomizer}} [options]
 * @returns {FixtureBundle}
 */
export function extendReadOnlyFixture(hash, customize, options) {
  const base = loadManualBackupFixture()
  const identity = options?.demoIdentity ? {
    tenantId: "demo-tenant-a", clientId: "demo-client-a", tenantName: "Demo Tenant A",
    username: "Demo Admin", domain: "", storageAccountName: "tvlocal-demo-a",
  } : null
  const install = /** @type {FixtureBundle["install"]} */ (new Function(`
    const identity = ${JSON.stringify(identity ?? undefined)};
    const handlers = (${base.install.toString()})(identity);
    delete handlers.ipcHandlers["backups:setScope"];
    delete handlers.apiRoutes["/api/backup/start"];
    delete handlers.apiRoutes["/api/backup/status"];
    const readPost = ${postBody.toString()};
    ${options?.prepare ? `(${options.prepare.toString()})(handlers, readPost);` : ""}
    (${customize.toString()})(handlers, readPost);
    return handlers;
  `))
  return {
    ...base, hash, install,
    replacements: identity ? {
      tenantId: "", tenantName: "", userEmail: "", userDisplayName: "", verifiedDomains: [],
    } : base.replacements,
  }
}
