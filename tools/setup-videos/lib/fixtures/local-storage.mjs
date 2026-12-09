import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
function customize({ ipcHandlers, apiRoutes }) {
  const [account] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  ipcHandlers["backups:settings"] = () => ({
    localFolder: "TenuVault Demo Backups",
    keyFingerprint: "DEMO-BACKUP-KEY",
    recoveryExported: false,
    hasLocalBackups: true,
  })

  // Settings mounts its other panels too. Their fixture responses cover reads only.
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  ipcHandlers["backupReader:status"] = () => ({
    supported: false,
    available: true,
    reader: null,
    services: ["intune", "conditionalAccess", "entra"],
    setupArguments: "",
  })

  /** @param {FixtureRequest} request */
  function assertList(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a demo history list request.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.action !== "list" || body.tenantId !== account.tenantId) {
      throw new Error("The local storage fixture only permits listing demo restore history.")
    }
  }

  apiRoutes["/api/restore-journal"] = request => {
    assertList(request)
    return { records: [] }
  }
  apiRoutes["/api/restore-safety"] = request => {
    assertList(request)
    return { accountIds: [], runs: [] }
  }
}

export function loadLocalStorageFixture() {
  return extendReadOnlyFixture("/portal/settings?section=storage", customize)
}
