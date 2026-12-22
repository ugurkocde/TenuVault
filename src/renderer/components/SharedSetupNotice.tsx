import { uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { KeyRound } from "lucide-react"
import { Link } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { Card, CardContent } from "~/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { needsSharedAccess, SHARED_ACCESS_PAUSE, SHARED_ACCESS_TITLE, type HostedSettingsState, type SharedAccess, type SharedSetupState } from "../../shared/hosted-settings"
import { listNames } from "./BackupAccessHelp"
import { bridge } from "../lib/bridge"

export const waitingForSharedAccess = (state?: SharedSetupState) => !state?.alternate && needsSharedAccess(state?.needsAccess)

export function useHostedSetup(tenantId?: string) {
  const id = tenantId?.toLowerCase()
  const [state, setState] = useState<HostedSettingsState>()
  useEffect(() => {
    const api = bridge.hostedSettings
    if (!id || !api) return
    let current = true
    let received = false
    const unsubscribe = api.onChanged(next => {
      if (next.tenantId !== id) return
      received = true
      setState(next)
    })
    void api.state(id).then(next => { if (current && !received) setState(next) }).catch(() => {
      if (current && !received) setState({ tenantId: id, enabled: false, sharing: false, phase: "error" })
    })
    return () => { current = false; unsubscribe() }
  }, [id])
  return state?.tenantId === id ? state : undefined
}

function resources(access: SharedAccess) {
  const { storage, runbook } = access
  return [
    ...(storage ? [{ ...storage, label: uiText("common.storageAccount"), name: storage.storageAccountName, group: storage.resourceGroupName, provider: "Microsoft.Storage/storageAccounts" }] : []),
    ...(runbook ? [{ ...runbook, label: uiText("settings.runbook"), name: runbook.automationAccount, group: runbook.resourceGroup, provider: "Microsoft.Automation/automationAccounts" }] : []),
  ]
}

export function sharedAccessRequest(access: SharedAccess) {
  const lines = [uiText("settings.pleaseGrantAzureAccessFor")]
  for (const resource of resources(access)) {
    const scope = resource.subscriptionId ? `/subscriptions/${resource.subscriptionId}/resourceGroups/${resource.group}/providers/${resource.provider}/${resource.name}`
      : uiText("settings.nameInResourceGroupGroup", { name: resource.name, group: resource.group })
    if (resource.missing.length) lines.push(uiText("settings.grantMissingOnScope", { missing: listNames(resource.missing), scope }))
    if (resource.unconfirmed?.length) lines.push(uiText("settings.pleaseVerifyThatMyAccount", { unconfirmed: listNames(resource.unconfirmed), scope }))
  }
  if (needsSharedAccess({ storage: access.storage })) {
    lines.push(uiText("settings.toGrantTheStorageRole"),
      "New-AzRoleAssignment -ObjectId $AdminGroupId -RoleDefinitionName $role -Scope $scope | Out-Null") // i18n-ignore: PowerShell command
  }
  return lines.join("\n\n")
}

export function SharedSetupNotice({ state, tenantId, compact = false, onCheck, onDifferent, onShared }: {
  state?: SharedSetupState
  tenantId: string
  compact?: boolean
  onCheck?: () => Promise<void>
  onDifferent?: () => Promise<void>
  onShared?: () => Promise<void>
}) {
  const ui = useUiText()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  const api = bridge.hostedSettings
  const run = async (action: () => Promise<unknown>) => {
    setFeedback("")
    setBusy(true)
    try { await action() }
    catch (error) { setFeedback(error instanceof Error ? error.message : ui("settings.theActionFailedTryAgain")) }
    finally { setBusy(false) }
  }
  if (!api) return null
  if (state?.alternate) return <>
    <Button type="button" variant="link" className="h-auto p-0 text-sm" disabled={busy}
    onClick={() => void run(onShared ?? (() => api.useSharedSetup(tenantId)))}>{ui("settings.goBackToTheShared")}</Button>
    {feedback && <p role="status" className="text-sm">{uiKnown(feedback)}</p>}
  </>
  const access = state?.needsAccess
  if (!access || !needsSharedAccess(access)) return null
  return <Card className="rounded-xl border-border bg-muted/40 py-3 shadow-none">
    <CardContent className="space-y-3 px-3 pb-0 sm:px-4">
      <div role="status" aria-live="polite" className="space-y-1">
        <h4 className="flex items-start gap-2 text-sm font-semibold text-foreground"><KeyRound className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{uiKnown(SHARED_ACCESS_TITLE)}</h4>
        <p className="text-xs text-muted-foreground">{state.scheduleUsesValidatedStorage
          ? ui("settings.scheduledBackupsCanUseThe")
          : uiKnown(SHARED_ACCESS_PAUSE)}</p>
      </div>
      {compact ? <Link className="text-sm font-medium underline underline-offset-2" to={`/portal/settings?section=transfer&tenant=${encodeURIComponent(tenantId)}#hosted-settings`}>{ui("settings.openSharedSettings")}</Link> : <>
        <dl className="grid gap-2 text-xs">
          {resources(access).map(({ label, name, group, provider, subscriptionId, missing, unconfirmed }) => <div key={label} className="min-w-0 rounded-lg border bg-card px-3 py-2">
            <dt className="break-words font-semibold text-foreground">{label} · {name}</dt>
            <dd className="mt-1 break-words text-muted-foreground">{ui("settings.resourceGroupGroup", { group })}{provider === "Microsoft.Storage/storageAccounts" && <>{" "}{ui("settings.subscriptionSubscriptionId", { subscriptionId })}</>}</dd>
            {missing.length > 0 && <dd className="mt-1 break-words text-foreground">{ui("settings.missingMissing", { missing: listNames(missing) })}</dd>}
            {!!unconfirmed?.length && <dd className="mt-1 break-words text-muted-foreground">{ui("settings.tenuvaultCouldNotConfirmYour", { unconfirmed: listNames(unconfirmed) })}</dd>}
          </div>)}
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(sharedAccessRequest(access))
            setFeedback(ui("common.copied"))
          })}>{ui("settings.copyAccessRequest")}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy}
            onClick={() => void run(onCheck ?? (() => api.sync(tenantId)))}>{ui("common.checkAgain")}</Button>
        </div>
        <button type="button" className="text-left text-xs font-medium text-foreground underline underline-offset-2" disabled={busy}
          onClick={() => setConfirm(true)}>{ui("settings.useADifferentStorageAccount")}</button>
        <span className="block text-xs text-muted-foreground empty:hidden" role="status" aria-live="polite">{uiKnown(feedback)}</span>
        <Dialog open={confirm} onOpenChange={setConfirm}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{ui("settings.useADifferentStorageAccountAnyway")}</DialogTitle>
              <DialogDescription>{ui("settings.otherAdminsWillKeepUsing")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setConfirm(false)}>{ui("common.cancel")}</Button>
              <Button type="button" disabled={busy} onClick={() => void run(async () => {
                await (onDifferent?.() ?? api.useDifferentSetup(tenantId, true))
                setConfirm(false)
              })}>{ui("settings.useADifferentSetup")}</Button>
            </DialogFooter>
            {confirm && <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden">{uiKnown(feedback)}</p>}
          </DialogContent>
        </Dialog>
      </>}
    </CardContent>
  </Card>
}
