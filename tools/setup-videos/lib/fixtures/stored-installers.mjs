import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
function customize({ ipcHandlers }) {
  const [account] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const { tenantId } = account
  const catalog = {
    storeName: "TenuVault Demo Installers",
    unreadableSources: true,
    warnings: ["A stored source could not be read. Check the source folder and recovery key."],
    sources: [
      {
        id: "demo-captured-toolkit", tenantId, keyId: "demo-installer-key",
        provenance: "intune-capture", format: "win32-source-zip",
        appName: "Demo Support Toolkit", fileName: "Demo-Support-Toolkit.zip",
        bytes: 48 * 1024 * 1024, sha256: "13a7bd6e".repeat(8), createdAt: "2026-12-08T14:00:00.000Z",
        receipt: {
          schema: 1, tenantId, appId: "demo-support-toolkit", appType: "#microsoft.graph.win32LobApp",
          contentVersion: "3", contentFileId: "sha256:" + "963c81d4".repeat(8),
          encryptedBytes: 48 * 1024 * 1024 + 128, encryptedSha256: "c14e2fa9".repeat(8),
        },
      },
      {
        id: "demo-legacy-utility", tenantId, keyId: "demo-installer-key",
        provenance: "administrator-selected", format: "intunewin",
        appName: "Demo Inventory Utility", fileName: "Demo-Inventory-Utility.intunewin",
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
