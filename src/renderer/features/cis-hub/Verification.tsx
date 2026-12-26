import { uiKnown, useUiText } from "@desktop/lib/i18n"
import type { ChangeSet } from "../shared/change-set"
import { targetingText } from "./CisFindingRow"

export function Verification({ check }: { check?: ChangeSet["cisCheck"] }) {
  const ui = useUiText()
  if (!check) return null
  return <section role="status" className="space-y-2 rounded-xl border p-3 text-sm">
    <strong>{ui("frameworks.hubVerification")}</strong>
    {check.state === "pending" ? <p>{ui("frameworks.hubPendingCheck")}</p> : check.state !== "checked" ? <p>{ui("frameworks.hubNoCheck")} {check.reason && ui(({ pack: "frameworks.hubCheckPack", access: "frameworks.hubCheckAccess", history: "frameworks.hubCheckHistory", read: "frameworks.hubCheckRead" } as const)[check.reason])}</p> : check.findings?.map(f =>
      <div key={f.key} className="break-all">
        <p>{f.settingId} · {uiKnown(f.status)}</p>
        {f.scope.map(({ policyName, targeting }, i) => <p key={i}>{policyName} · {targetingText({ policyName, policyId: "", targeting, value: null })}
          {targeting?.targets.map((t, j) => <span key={j}> · {t.kind === "allDevices" ? ui("common.allDevices") : t.kind === "allUsers" ? ui("common.allUsers") : t.kind === "exclusion" ? ui("common.excluded") : ""} {t.groupId} {t.filterId} {t.filterMode}</span>)}
        </p>)}
      </div>)}
  </section>
}
