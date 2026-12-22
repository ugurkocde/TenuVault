import { UiText, uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useMemo, useRef, useState } from "react"
import { ShieldCheck } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Checkbox } from "~/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { useTenants } from "~/contexts/TenantContext"
import type { McpPendingActionView } from "../../shared/ipc"
import { isTenuVaultApp } from "../../shared/tenant-connection"
import { mcpSafeText } from "../../shared/mcp-text"
import { bridge } from "../lib/bridge"
import { requestAcknowledgement } from "../lib/disclaimer"
import { AddPermissions } from "./AddPermissions"

export function mcpCountdownText(expiresAt: string, nowMs: number): string {
  const remaining = Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 1000))
  return `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`
}

export function mcpPredictedLabel(predicted: string): string {
  switch (predicted) {
    case "create_copy": return uiText("common.createCopy")
    case "update_in_place": return uiText("mcpActionHost.updateInPlace")
    case "recreate": return uiText("common.recreate")
    case "skip_unchanged": return uiText("mcpActionHost.alreadyMatches")
    case "blocked": return uiText("common.blocked")
    default: return uiText("common.restore")
  }
}

/**
 * In-app confirmation for guarded MCP actions. Mounted app-wide: an AI client can ask, but
 * only the admin here can approve. Default focus is Deny and Enter never approves.
 */
export function reviewMcpAction(actionId: string) {
  window.dispatchEvent(new CustomEvent("mcp-review", { detail: actionId }))
}

export function McpActionHost() {
  const [actions, setActions] = useState<McpPendingActionView[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [deferred, setDeferred] = useState<string[]>([])

  useEffect(() => {
    let current = true
    const update = (next: McpPendingActionView[]) => {
      const waiting = next.filter(action => action.status === "pending_approval")
      setActions(waiting)
      setDeferred(ids => ids.filter(id => waiting.some(action => action.actionId === id)))
    }
    const unsubscribe = bridge.mcp.onPendingAction(next => { current = false; update(next) })
    void bridge.mcp.pendingActions().then(next => { if (current) update(next) }, () => undefined)
    const review = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      setSelectedId(id)
      setDeferred(ids => ids.filter(item => item !== id))
    }
    window.addEventListener("mcp-review", review)
    return () => { current = false; unsubscribe(); window.removeEventListener("mcp-review", review) }
  }, [])

  const waiting = actions.filter(item => !deferred.includes(item.actionId))
  const action = waiting.find(item => item.actionId === selectedId) ?? waiting[0]
  if (!action) return null
  return (
    <McpActionDialog
      key={action.actionId}
      action={action}
      onDismiss={() => setDeferred(ids => [...ids, action.actionId])}
      onRefresh={next => setActions(items => items.map(item => item.actionId === next.actionId ? next : item))}
    />
  )
}

function McpActionDialog({ action, onDismiss, onRefresh }: {
  action: McpPendingActionView
  onDismiss: () => void
  onRefresh: (action: McpPendingActionView) => void
}) {
  const ui = useUiText()
  const tenants = useTenants()
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [disclaimerDone, setDisclaimerDone] = useState(false)
  const [nowMs, setNowMs] = useState(Date.now())
  const denyRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const destination = action.targetTenantId ?? action.tenantId
  const tenant = useMemo(
    () => tenants.find(t => t.credentials?.tenantId?.toLowerCase() === destination.toLowerCase()),
    [tenants, destination],
  )
  const clientId = tenant?.credentials?.appId ?? ""
  const disclaimerBlocked = action.disclaimerRequired && !disclaimerDone
  const scopesBlocked = action.missingScopes.length > 0
  const replaceBlocked = action.mode === "replace" && !checked
  const canApprove = !busy && !disclaimerBlocked && !scopesBlocked && !replaceBlocked &&
    Date.parse(action.expiresAt) > nowMs && !action.items.some(item => item.blocker || item.predicted === "blocked")

  const resolve = async (decision: "approve" | "deny") => {
    if (busy) return
    if (decision === "approve" && !canApprove) return
    setBusy(true); setErrorText(null)
    try {
      await bridge.mcp.resolveAction(action.actionId, decision, action.planHash)
      onDismiss()
    } catch (failure) {
      setErrorText(failure instanceof Error ? mcpSafeText(failure.message, 500) : ui("mcpActionHost.theDecisionCouldNotBe"))
      setBusy(false)
    }
  }

  const reviewDisclaimer = async () => {
    try {
      if (await requestAcknowledgement([destination])) setDisclaimerDone(true)
    } catch { setErrorText(ui("mcpActionHost.couldNotSaveYourAcknowledgement")) }
  }

  const refreshScopes = async (explicit = false) => {
    try {
      const next = await bridge.mcp.refreshActionGates(action.actionId)
      const refreshed = next.find(item => item.actionId === action.actionId)
      if (refreshed?.status === "pending_approval") {
        onRefresh(refreshed)
        if (explicit && refreshed.missingScopes.length) {
          setErrorText(ui("mcpActionHost.restorePermissionsAreStillMissing"))
        }
      } else onDismiss()
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : ui("mcpActionHost.permissionsCouldNotBeChecked"))
    }
  }

  const refreshAccess = async () => {
    if (busy) return
    setBusy(true); setErrorText(null)
    try {
      await bridge.auth.refreshRestoreAccess(destination)
      await refreshScopes(true)
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : ui("mcpActionHost.restoreAccessCouldNotBe"))
    } finally { setBusy(false) }
  }

  const tenantLabel = mcpSafeText(action.targetTenantName ?? action.tenantName, 200)

  return (
    <Dialog open>
        <DialogContent
          hideClose
          className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
          onOpenAutoFocus={event => { event.preventDefault(); denyRef.current?.focus() }}
          data-testid="mcp-action-modal"
          onEscapeKeyDown={(event) => { event.preventDefault(); void resolve("deny") }}
          onInteractOutside={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.target as HTMLElement).tagName !== "TEXTAREA") event.preventDefault()
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-xl">
              <ShieldCheck className="h-5 w-5 text-coral-600" aria-hidden="true" />
              {action.kind === "restore" ? ui("mcpActionHost.approveRestoreFromAiClient") : ui("mcpActionHost.approveBackupFromAiClient")}
            </DialogTitle>
            <DialogDescription>
              <UiText id="mcpActionHost.checkRequestActionIdAnd" values={{ actionId: action.actionId.slice(0, 8), expiresAt: mcpCountdownText(action.expiresAt, nowMs) }} components={{ strong: <strong className="font-mono" />, strong1: <strong className="text-gray-900 dark:text-gray-100" /> }} />
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <p className="text-xs text-gray-500 dark:text-gray-400">
              <UiText id="mcpActionHost.selfReportedClientUnverifiedClient" values={{ clientName: mcpSafeText(action.clientName, 100) }} components={{ span: <span className="break-words" /> }} />
            </p>
            {action.reason && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                <UiText id="mcpActionHost.aiProvidedNoteUnverifiedReason" values={{ reason: mcpSafeText(action.reason, 240) }} components={{ span: <span className="break-words" /> }} />
              </p>
            )}
            <div className="space-y-1 break-words rounded-2xl bg-secondary px-4 py-3">
              {destination !== action.tenantId && (
                <p><UiText id="mcpActionHost.sourceTenantNameTenantId" values={{ tenantName: mcpSafeText(action.tenantName, 200), tenantId: mcpSafeText(action.tenantId, 50) }} components={{ strong: <strong />, span: <span className="text-xs text-muted-foreground" /> }} /></p>
              )}
              <p>{destination === action.tenantId ? ui("common.tenant") : ui("mcpActionHost.destination")} <strong>{tenantLabel}</strong> <span className="text-xs text-muted-foreground">{mcpSafeText(destination, 50)}</span></p>
              {action.backupId && <p><UiText id="mcpActionHost.backupBackupId" values={{ backupId: mcpSafeText(action.backupId, 100) }} components={{ span: <span className="font-mono text-xs" /> }} /></p>}
              {action.mode && <p><strong>{action.mode === "replace" ? ui("common.replaceInPlace") : ui("common.createCopies")}</strong> · {action.includeAssignments ? ui("mcpActionHost.includeAssignments") : ui("mcpActionHost.withoutAssignments")}</p>}
              {action.planNote && <p className="text-xs">{uiKnown(mcpSafeText(action.planNote, 500))}</p>}
            </div>

            {action.kind === "restore" && (
              <ul className="space-y-2">
                {action.items.map(item => (
                  <li key={`${item.folder}/${item.itemId}`} className="rounded-2xl border border-gray-200 p-3 dark:border-gray-800">
                    <p className="break-words font-medium text-gray-900 dark:text-gray-100">{mcpSafeText(item.displayName, 200)}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{mcpSafeText(item.folder, 100)} · {mcpPredictedLabel(item.predicted)} · {mcpSafeText(item.itemId, 160)}</p>
                    {item.blocker && <p className="mt-1 break-words text-xs text-red-600">{uiKnown(mcpSafeText(item.blocker, 300))}</p>}
                    {item.diffSummary.length > 0 && (
                      <ul className="mt-1 space-y-0.5 text-xs text-gray-600 dark:text-gray-300">
                        {item.diffSummary.map((line, index) => (
                          <li key={index} className="break-words">{uiKnown(mcpSafeText(line, 300))}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {action.kind === "backup" && (
              <p>
                {action.retryOf ? ui("mcpActionHost.retryFailedItemsFromBackup", { retryOf: mcpSafeText(action.retryOf, 80) })
                  : action.excludedFolders === undefined ? ui("mcpActionHost.startABackupUsingThe")
                  : action.excludedFolders.length ? ui("mcpActionHost.backUpEverythingExceptExcluded", { excludedFolders: action.excludedFolders.map(f => mcpSafeText(f, 80)).join(", ") })
                  : ui("mcpActionHost.startABackupWithNo")}
              </p>
            )}

            {disclaimerBlocked && (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/40">
                <p className="text-amber-950 dark:text-amber-100">{ui("mcpActionHost.acceptTheTenantDisclaimerBefore")}</p>
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void reviewDisclaimer()}>
                  {ui("mcpActionHost.reviewAcceptTenantDisclaimer")}
                </Button>
              </div>
            )}

            {scopesBlocked && (
              <div className="rounded-2xl border border-blue-200 bg-blue-50 p-3 dark:border-blue-900 dark:bg-blue-950/40">
                <p className="break-words">{ui("mcpActionHost.missingMicrosoftGraphPermissions")}{" "}{action.missingScopes.map(s => mcpSafeText(s, 120)).join(", ")}</p>
                {isTenuVaultApp(clientId) && <p>{ui("mcpActionHost.reviewRestorePermissionsInSettings")}</p>}
                {clientId && !isTenuVaultApp(clientId)
                  ? <AddPermissions tenantId={destination} clientId={clientId} missing={action.missingScopes} restoring onComplete={() => void refreshScopes()} />
                  : <Button type="button" variant="outline" size="sm" className="mt-2" disabled={busy} onClick={() => void refreshAccess()}>{ui("mcpActionHost.refreshRestoreAccess")}</Button>}
              </div>
            )}

            {action.mode === "replace" && (
              <label className="flex items-start gap-2">
                <Checkbox className="mt-0.5" checked={checked} onCheckedChange={value => setChecked(value === true)} />
                <span>{ui("mcpActionHost.iUnderstandThisOverwritesLive", { tenantLabel })}</span>
              </label>
            )}
            {errorText && <p role="alert" className="break-words text-xs text-red-600">{uiKnown(errorText)}</p>}
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" className="mr-auto" variant="ghost" disabled={busy} onClick={onDismiss}>{ui("mcpActionHost.reviewLaterInLocalMcp")}</Button>
            <Button ref={denyRef} type="button" variant="outline" disabled={busy} onClick={() => void resolve("deny")}>{ui("mcpActionHost.deny")}</Button>
            <Button type="button" disabled={!canApprove} onClick={() => void resolve("approve")}>
              {busy ? ui("common.working") : ui("mcpActionHost.approveExecute")}
            </Button>
          </div>
        </DialogContent>
    </Dialog>
  )
}
