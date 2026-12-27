import { useState } from "react"
import { uiKnown, useUiText } from "@desktop/lib/i18n"
import type { Tenant } from "~/contexts/TenantContext"
import type { SettingNames } from "../../../shared/intune/drift"
import { settingDisplayName } from "../../../shared/frameworks/cis-display"
import { featureCall } from "../../lib/feature-api"
import { PATH } from "../cis-remediation/api"
import type { ChangeSet } from "../shared/change-set"
import { targetingText } from "./CisFindingRow"

export function Verification({ check, tenant, id, rollback, refresh, names, groups }: {
  check?: ChangeSet["cisCheck"]; tenant: Tenant; id: string; rollback?: boolean; refresh: () => void
  names?: SettingNames; groups?: Record<string, string>
}) {
  const ui = useUiText()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  if (!check) return null
  const retry = async () => {
    setBusy(true)
    setError("")
    try {
      await featureCall(PATH, tenant, "check-again", { id, rollback })
      refresh()
    } catch (e) { setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed")) }
    finally { setBusy(false) }
  }
  return <section role="status" className="space-y-2 rounded-xl border p-3 text-sm">
    {check.state !== "checked" ? <>
      <p>{ui(check.state === "pending" ? "frameworks.hubPendingCheck" : check.historyLimit ? "frameworks.hubCheckNotSaved" : "frameworks.hubNoCheck")}</p>
      {check.historyLimit ? <p>{ui(check.historyLimit === "count" ? "frameworks.hubCheckCount" : "frameworks.hubCheckSize")}</p> : check.reason && <p>{ui(({ plan: "frameworks.hubCheckPlan", pack: "frameworks.hubCheckPack", access: "frameworks.hubCheckAccess", history: "frameworks.hubCheckHistory", read: "frameworks.hubCheckRead" } as const)[check.reason])}</p>}
      {check.reason !== "plan" && <button type="button" disabled={busy} onClick={() => void retry()} className="font-medium text-blue-700">{ui("common.checkAgain")}</button>}
      {error && <p role="alert">{error}</p>}
    </> : check.findings?.map(f =>
      <div key={f.key} className="break-words">
        <p>{names && settingDisplayName(f.settingId, names)} · {f.status === "Present" ? ui("frameworks.matchesRecommended") : uiKnown(f.status)}</p>
        {!f.scope.length && <p>{ui("frameworks.hubNoSetting")}</p>}
        {f.scope.map(({ policyName, targeting }, i) => <p key={i}>{policyName} · {targetingText({ policyName, policyId: "", targeting, value: null })}
          {targeting?.targets.map((t, j) => <span key={j}> · {t.kind === "allDevices" ? ui("common.allDevices") : t.kind === "allUsers" ? ui("common.allUsers") : t.kind === "exclusion" ? ui("common.excluded") : ""} {t.groupId && (groups?.[t.groupId.toLowerCase()] ?? t.groupId)} {t.filterId} {t.filterMode}</span>)}
        </p>)}
      </div>)}
    <p className="text-xs text-gray-600">{ui("frameworks.hubVerification")}</p>
  </section>
}
