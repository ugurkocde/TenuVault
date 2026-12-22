import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
function customize({ ipcHandlers }) {
  const [account] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const { tenantId } = account
  const catalog = {
    storeName: "TenuVault Installers",
    unreadableSources: true,
    warnings: ["A stored source could not be read. Check the source folder and recovery key."],
    sources: [
      {
        id: "captured-toolkit", tenantId, keyId: "installer-key",
        provenance: "intune-capture", format: "win32-source-zip",
        appName: "Contoso Support Toolkit", fileName: "Contoso-Support-Toolkit.zip",
        bytes: 48 * 1024 * 1024, sha256: "13a7bd6e".repeat(8), createdAt: "2026-12-08T14:00:00.000Z",
        receipt: {
          schema: 1, tenantId, appId: "support-toolkit", appType: "#microsoft.graph.win32LobApp",
          contentVersion: "3", contentFileId: "sha256:" + "963c81d4".repeat(8),
          encryptedBytes: 48 * 1024 * 1024 + 128, encryptedSha256: "c14e2fa9".repeat(8),
        },
      },
      {
        id: "legacy-utility", tenantId, keyId: "installer-key",
        provenance: "administrator-selected", format: "intunewin",
        appName: "Contoso Inventory Utility", fileName: "Contoso-Inventory-Utility.intunewin",
        bytes: 19 * 1024 * 1024, sha256: "a86c3b2e".repeat(8), createdAt: "2026-11-25T14:00:00.000Z",
      },
    ],
  }

  ipcHandlers["appSources:list"] = requestedTenant => {
    if (requestedTenant !== tenantId) throw new Error("Unknown demo installer tenant.")
    return catalog
  }
}

export function loadStoredInstallersFixture() {
  return extendReadOnlyFixture("/portal/app-backup/versions", customize)
}
