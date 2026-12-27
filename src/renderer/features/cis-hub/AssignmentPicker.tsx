import { useEffect, useState } from "react"
import { useUiText, uiKnown } from "@desktop/lib/i18n"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Button } from "~/components/ui/button"
import type { Tenant } from "~/contexts/TenantContext"
import type { Item } from "../../../shared/intune/registry"
import { assignsAnything, targetOfAssignment } from "../../../shared/oib/assignments"
import { ASSIGNMENT_ACCESS_CONTEXT, useGroupAccessMissing } from "../../components/GroupAccess"
import { AssignmentEditor, assignmentReady, assignmentSummary, assignmentTargets, newAssignment, specFor, type AssignmentData } from "../../components/oib/AssignmentEditor"
import { assignmentText } from "../../lib/assignment-text"
import { featureCall } from "../../lib/feature-api"
import { PATH, type Deployment } from "../cis-remediation/api"

export const initialChoice = () => ({ data: newAssignment(), acknowledged: false })
export type Choice = ReturnType<typeof initialChoice>

export function assignmentInput(choice: Choice, platform: string) {
  const targets = assignmentTargets([{ platform: platform.toLowerCase() === "macos" ? "macos" : "windows", folder: "ConfigurationPolicies" }])
  const spec = specFor(choice.data, targets)
  const broad = !!(spec.allUsers || spec.allDevices)
  return { targets, spec, broad, valid: assignmentReady(choice.data, targets) && (!broad || choice.acknowledged), active: assignsAnything(spec) }
}

export function AssignmentPicker({ tenant, platform, value, change }: {
  tenant: Tenant; platform: string; value: Choice; change: React.Dispatch<React.SetStateAction<Choice>>
}) {
  const ui = useUiText()
  const { data } = value
  const { targets, broad } = assignmentInput(value, platform)
  const connection = { tenantId: tenant.credentials!.tenantId, appId: tenant.credentials!.appId, name: tenant.name }
  const missing = useGroupAccessMissing(connection, data.readable)
  const update = (fn: (previous: AssignmentData) => AssignmentData) => change(old => {
    const next = fn(old.data)
    return { data: next, acknowledged: next.spec === old.data.spec && old.acknowledged }
  })
  return <div className="space-y-3">
    <AssignmentEditor policyLabel={ui("frameworks.hubAffected")} state={{ tenant: connection, data, update }} targets={targets} accessMissing={missing} accessContext={ui(ASSIGNMENT_ACCESS_CONTEXT)} />
    {assignmentSummary(data, targets, ui("common.assignments")).map((text, i) => <p key={i} className="text-sm">{text}</p>)}
    {broad && <label className="flex items-center gap-2 text-sm text-amber-800">
      <input type="checkbox" checked={value.acknowledged} onChange={event => change({ data, acknowledged: event.target.checked })} />
      {ui("frameworks.hubBroad")}
    </label>}
  </div>
}

export interface AssignmentTarget { policyId: string; findingKey: string; runId: string; platform: string }

export function AssignmentDialog({ tenant, target, close }: {
  tenant: Tenant; target: AssignmentTarget; close: (id?: string) => void
}) {
  const ui = useUiText()
  const [scope, setScope] = useState<{ base: string; current: Item[]; name: string; names: Record<string, string> }>()
  const [choice, change] = useState(initialChoice)
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [remove, setRemove] = useState<string[]>([])
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const { valid, active, spec } = assignmentInput(choice, target.platform)
  useEffect(() => {
    let current = true
    void featureCall<NonNullable<typeof scope>>(PATH, tenant, "assignment-scope", { ...target })
      .then(result => { if (current) setScope(result) })
      .catch(e => { if (current) setError(uiKnown(e.message)) })
    return () => { current = false }
  }, [target, tenant])
  const widens = scope?.current.some(item => remove.includes(targetOfAssignment(item)) && String((item.target as Item)["@odata.type"]).endsWith("exclusionGroupAssignmentTarget"))
  const review = async () => {
    if (!scope || busy) return
    setBusy(true)
    try {
      const result = await featureCall<{ deployment: Deployment }>(PATH, tenant, "assignment-plan", {
        ...target, base: scope.base, assignment: spec, confirmBroad: choice.acknowledged, removeTargets: remove, confirmRemoval,
        assignmentTitle: ui("oib.manageAssignments"),
      })
      close(result.deployment.id)
    } catch (e) { setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed")) }
    finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>{ui("oib.manageAssignments")} · {tenant.name}</DialogTitle><DialogDescription>{scope?.name}</DialogDescription></DialogHeader>
      {scope ? <>
        {scope.current.length === 0 && <p>{ui("common.unassigned")}</p>}
        {scope.current.map((item, index) => {
          const id = targetOfAssignment(item)
          return <label key={index} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={remove.includes(id)} onChange={event => { setConfirmRemoval(false); setRemove(event.target.checked ? [...remove, id] : remove.filter(key => key !== id)) }} />
            {ui("common.remove")} · {assignmentText(item, scope.names, scope.names)}
          </label>
        })}
        {widens && <label className="flex items-center gap-2"><input type="checkbox" checked={confirmRemoval} onChange={event => setConfirmRemoval(event.target.checked)} />{uiKnown("Confirm that removing the exclusion can widen access.")}</label>}
        <AssignmentPicker tenant={tenant} platform={target.platform} value={choice} change={change} />
      </> : !error && <p role="status">{ui("common.loading")}</p>}
      {error && <p role="alert">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => close()}>{ui("common.cancel")}</Button>
        <Button disabled={!scope || busy || (widens && !confirmRemoval) || !valid || (!active && !remove.length)} onClick={() => void review()}>{ui("shared.reviewDiff")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
