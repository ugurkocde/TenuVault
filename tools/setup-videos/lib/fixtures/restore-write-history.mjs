import { extendSettingsFixture } from "./settings-base.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
function customize({ ipcHandlers, apiRoutes }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const objectId = "00000000-0000-0000-0000-000000000000"
  // Oldest first, as the journal lists them; Settings shows the newest first.
  const records = [
    {
      key: "write-1", label: "WIN - Defender Baseline", at: "2026-12-08T14:02:11.000Z", state: "reconciled", tenant: tenantId,
      method: "POST", path: "deviceManagement/configurationPolicies", objectId,
    },
    {
      key: "write-2", label: "WIN - BitLocker Encryption Baseline", at: "2026-12-08T14:02:19.000Z", state: "complete", tenant: tenantId,
      method: "POST", path: "deviceManagement/configurationPolicies", objectId,
    },
    {
      key: "write-3", label: "WIN - Compliance Baseline", at: "2026-12-09T09:41:37.000Z", state: "uncertain", tenant: tenantId,
      method: "POST", path: "deviceManagement/deviceCompliancePolicies",
    },
  ]
  let lists = 0
  // Read-only: the walkthrough lists the journal and never resolves a record.
  apiRoutes["/api/restore-journal"] = (/** @type {FixtureRequest} */ request) => {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a history list request.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.action !== "list" || body.tenantId !== tenantId) throw new Error("Only listing the restore write history is permitted.")
    if (++lists > 4) throw new Error("Unexpected number of history reads.")
    return { records }
  }
}

export function loadRestoreWriteHistoryFixture() {
  return extendSettingsFixture("/portal/settings?section=storage", customize)
}
