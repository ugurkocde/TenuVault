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
    case "create_copy": return "Create copy"
    case "update_in_place": return "Update in place"
    case "recreate": return "Recreate"
    case "skip_unchanged": return "Already matches"
    case "blocked": return "Blocked"
    default: return "Restore"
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
      setErrorText(failure instanceof Error ? mcpSafeText(failure.message, 500) : "The decision could not be saved.")
      setBusy(false)
    }
  }

  const reviewDisclaimer = async () => {
    try {
      if (await requestAcknowledgement([destination])) setDisclaimerDone(true)
    } catch { setErrorText("Could not save your acknowledgement. Try again.") }
  }

  const refreshScopes = async (explicit = false) => {
    try {
      const next = await bridge.mcp.refreshActionGates(action.actionId)
      const refreshed = next.find(item => item.actionId === action.actionId)
      if (refreshed?.status === "pending_approval") {
        onRefresh(refreshed)
        if (explicit && refreshed.missingScopes.length) {
          setErrorText("Restore permissions are still missing. After granting consent, wait a minute before refreshing again.")
        }
      } else onDismiss()
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : "Permissions could not be checked again.")
    }
  }

  const refreshAccess = async () => {
    if (busy) return
    setBusy(true); setErrorText(null)
    try {
      await bridge.auth.refreshRestoreAccess(destination)
      await refreshScopes(true)
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : "Restore access could not be refreshed.")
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
              {action.kind === "restore" ? "Approve restore from AI client?" : "Approve backup from AI client?"}
            </DialogTitle>
            <DialogDescription>
              Check request <strong className="font-mono">{action.actionId.slice(0, 8)}</strong> and the tenant in your device prompt before verifying. Never let an assistant approve for you. This request expires in{" "}
              <strong className="text-gray-900 dark:text-gray-100">{mcpCountdownText(action.expiresAt, nowMs)}</strong>.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Self-reported client (unverified): <span className="break-words">{mcpSafeText(action.clientName, 100)}</span>
            </p>
            {action.reason && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                AI-provided note (unverified): <span className="break-words">{mcpSafeText(action.reason, 240)}</span>
              </p>
            )}
            <div className="space-y-1 break-words rounded-2xl bg-secondary px-4 py-3">
              {destination !== action.tenantId && (
                <p>Source <strong>{mcpSafeText(action.tenantName, 200)}</strong> <span className="text-xs text-muted-foreground">{mcpSafeText(action.tenantId, 50)}</span></p>
              )}
              <p>{destination === action.tenantId ? "Tenant" : "Destination"} <strong>{tenantLabel}</strong> <span className="text-xs text-muted-foreground">{mcpSafeText(destination, 50)}</span></p>
              {action.backupId && <p>Backup <span className="font-mono text-xs">{mcpSafeText(action.backupId, 100)}</span></p>}
              {action.mode && <p><strong>{action.mode === "replace" ? "Replace in place" : "Create copies"}</strong> · {action.includeAssignments ? "Include assignments" : "Without assignments"}</p>}
              {action.planNote && <p className="text-xs">{mcpSafeText(action.planNote, 500)}</p>}
            </div>

            {action.kind === "restore" && (
              <ul className="space-y-2">
                {action.items.map(item => (
                  <li key={`${item.folder}/${item.itemId}`} className="rounded-2xl border border-gray-200 p-3 dark:border-gray-800">
                    <p className="break-words font-medium text-gray-900 dark:text-gray-100">{mcpSafeText(item.displayName, 200)}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{mcpSafeText(item.folder, 100)} · {mcpPredictedLabel(item.predicted)} · {mcpSafeText(item.itemId, 160)}</p>
                    {item.blocker && <p className="mt-1 break-words text-xs text-red-600">{mcpSafeText(item.blocker, 300)}</p>}
                    {item.diffSummary.length > 0 && (
                      <ul className="mt-1 space-y-0.5 text-xs text-gray-600 dark:text-gray-300">
                        {item.diffSummary.map((line, index) => (
                          <li key={index} className="break-words">{mcpSafeText(line, 300)}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {action.kind === "backup" && (
              <p>
                {action.retryOf ? `Retry failed items from backup ${mcpSafeText(action.retryOf, 80)}.`
                  : action.excludedFolders === undefined ? "Start a backup using the tenant’s saved scope or the default scope if none is saved."
                  : action.excludedFolders.length ? `Back up everything except ${action.excludedFolders.map(f => mcpSafeText(f, 80)).join(", ")}.`
                  : "Start a backup with no folders excluded."}
              </p>
            )}

            {disclaimerBlocked && (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/40">
                <p className="text-amber-950 dark:text-amber-100">Accept the tenant disclaimer before approving this change.</p>
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void reviewDisclaimer()}>
                  Review &amp; Accept Tenant Disclaimer
                </Button>
              </div>
            )}

            {scopesBlocked && (
              <div className="rounded-2xl border border-blue-200 bg-blue-50 p-3 dark:border-blue-900 dark:bg-blue-950/40">
                <p className="break-words">Missing Microsoft Graph permissions: {action.missingScopes.map(s => mcpSafeText(s, 120)).join(", ")}</p>
                {isTenuVaultApp(clientId) && <p>Review restore permissions in Settings &gt; Sign-in, then refresh access.</p>}
                {clientId && !isTenuVaultApp(clientId)
                  ? <AddPermissions tenantId={destination} clientId={clientId} missing={action.missingScopes} restoring onComplete={() => void refreshScopes()} />
                  : <Button type="button" variant="outline" size="sm" className="mt-2" disabled={busy} onClick={() => void refreshAccess()}>Refresh restore access</Button>}
              </div>
            )}

            {action.mode === "replace" && (
              <label className="flex items-start gap-2">
                <Checkbox className="mt-0.5" checked={checked} onCheckedChange={value => setChecked(value === true)} />
                <span>I understand this overwrites live policy settings in {tenantLabel}</span>
              </label>
            )}
            {errorText && <p role="alert" className="break-words text-xs text-red-600">{errorText}</p>}
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" className="mr-auto" variant="ghost" disabled={busy} onClick={onDismiss}>Review later in Local MCP</Button>
            <Button ref={denyRef} type="button" variant="outline" disabled={busy} onClick={() => void resolve("deny")}>Deny</Button>
            <Button type="button" disabled={!canApprove} onClick={() => void resolve("approve")}>
              {busy ? "Working" : "Approve & Execute"}
            </Button>
          </div>
        </DialogContent>
    </Dialog>
  )
}
