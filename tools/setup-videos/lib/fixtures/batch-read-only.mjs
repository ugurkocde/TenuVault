import { loadManualBackupFixture } from "./manual-backup.mjs"

/** @import { FixtureBundle, FixtureHandlers } from "../electron-host.mjs" */

/**
 * The installer runs in the isolated Electron main process. The customizer
 * must be self-contained because the host receives its source, not a closure.
 * @param {string} hash
 * @param {(handlers: FixtureHandlers) => void} customize
 * @returns {FixtureBundle}
 */
export function extendReadOnlyFixture(hash, customize) {
  const base = loadManualBackupFixture()
  const install = /** @type {FixtureBundle["install"]} */ (new Function(`
    const handlers = (${base.install.toString()})();
    delete handlers.ipcHandlers["backups:setScope"];
    delete handlers.apiRoutes["/api/backup/start"];
    delete handlers.apiRoutes["/api/backup/status"];
    (${customize.toString()})(handlers);
    return handlers;
  `))
  return { ...base, hash, install }
}
