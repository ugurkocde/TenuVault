import { uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { DOCS_HOME_URL } from "../../shared/constants"
import type { ServicesStatus } from "../../shared/ipc"
import { entraApiPermissionsUrl } from "../../shared/services/modules"
import { bridge } from "../lib/bridge"
import { servicesStatusKey, useOptionalPermission, type PermissionTenant } from "../features/notifications/optional-permissions"

type GroupTenant = PermissionTenant & { name: string }

export const ASSIGNMENT_ACCESS_CONTEXT = uiSource("groupAccess.assignmentsCannotBeChangedUntil")

export const groupAccessMissing = (readable: boolean | null, granted: boolean | null | undefined) => readable === false || granted === false

export function groupRecheckResult(result?: Pick<ServicesStatus, "optional" | "error">) {
  const granted = result?.error ? null : result?.optional?.find(entry => entry.id === "groupRead")?.granted
  if (granted === true) return { granted, message: "" }
  if (granted === false) return { granted, message: uiText("groupAccess.stillNotGrantedAdminConsent") }
  return { granted: null, message: uiText("groupAccess.thePermissionCouldNotBe") }
}

export function useGroupAccessMissing(tenant: PermissionTenant | null, readable: boolean | null) {
  return groupAccessMissing(readable, useOptionalPermission(tenant, "groupRead")?.granted)
}

export function GroupAccessCard({ tenant, context, verifyingSelection, onRecheck }: { tenant: GroupTenant; context?: string; verifyingSelection?: boolean; onRecheck?: () => void }) {
  const ui = useUiText()
  const client = useQueryClient()
  const [checking, setChecking] = useState(false)
  const [status, setStatus] = useState("")
  const check = async () => {
    setChecking(true)
    setStatus(ui("groupAccess.checkingThePermission"))
    const key = servicesStatusKey(tenant.tenantId, tenant.appId)
    try {
      await client.cancelQueries({ queryKey: key, exact: true })
      const result = await bridge.services.status(tenant.tenantId, tenant.appId, true)
      const refreshed = groupRecheckResult(result)
      if (refreshed.granted !== null) client.setQueryData(key, result)
      setStatus(refreshed.message)
      if (refreshed.granted === true) onRecheck?.()
    } catch {
      setStatus(groupRecheckResult().message)
    } finally {
      setChecking(false)
    }
  }
  return <div className="space-y-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
    <div role="alert" className="space-y-2">
      <h4 className="font-semibold" tabIndex={-1}>{verifyingSelection ? ui("groupAccess.groupAccessIsNeededToVerify") : ui("groupAccess.groupAccessIsNeededTo")}</h4>
      <p>{verifyingSelection
        ? ui("groupAccess.tenuvaultCannotReadGroupsInTenant", { tenantName: tenant.name })
        : ui("groupAccess.tenuvaultCannotReadGroupsIn", { tenantName: tenant.name })}</p>
      {context && <p>{uiKnown(context)}</p>}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <a className="underline underline-offset-2" href={entraApiPermissionsUrl(tenant.appId)} target="_blank" rel="noreferrer">{ui("common.openInEntra")}</a>
      <button type="button" className="rounded-full border border-current px-3 py-1 disabled:opacity-60" disabled={checking} onClick={() => void check()}>{ui("common.checkAgain")}</button>
      <a className="underline underline-offset-2" href={`${DOCS_HOME_URL}security/permissions/#group-read-groupmemberreadall`} target="_blank" rel="noreferrer">{ui("groupAccess.howToAddIt")}</a>
    </div>
    <div role="status">{status}</div>
  </div>
}
