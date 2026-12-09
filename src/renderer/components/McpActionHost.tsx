import { useEffect, useMemo, useRef, useState } from "react"
import { ShieldCheck } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Checkbox } from "~/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { useTenants } from "~/contexts/TenantContext"
import type { McpPendingActionView } from "../../shared/ipc"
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
export function McpActionHost() {
  const tenants = useTenants()
  const [actions, setActions] = useState<McpPendingActionView[]>([])
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [disclaimerDone, setDisclaimerDone] = useState(false)
  const [nowMs, setNowMs] = useState(Date.now())
  const denyRef = useRef<HTMLButtonElement>(null)
  const action = actions[0] ?? null

  useEffect(() => {
    let current = true
    const unsubscribe = bridge.mcp.onPendingAction(next => setActions(next))
    bridge.mcp.pendingActions().then(next => { if (current) setActions(next) }, () => undefined)
    return () => { current = false; unsubscribe() }
  }, [])

  useEffect(() => {
    setChecked(false); setBusy(false); setErrorText(null); setDisclaimerDone(false)
    if (action) requestAnimationFrame(() => denyRef.current?.focus())
  }, [action?.actionId])

  useEffect(() => {
    if (!action) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [action?.actionId])

  const tenant = useMemo(
    () => tenants.find(t => t.credentials?.tenantId?.toLowerCase() === action?.tenantId.toLowerCase()),
    [tenants, action?.tenantId],
  )
  const clientId = tenant?.credentials?.appId ?? ""
  const disclaimerBlocked = !!action?.disclaimerRequired && !disclaimerDone
  const scopesBlocked = !!action && action.missingScopes.length > 0
  const replaceBlocked = action?.mode === "replace" && !checked
  const canApprove = !!action && !busy && !disclaimerBlocked && !scopesBlocked && !replaceBlocked

  const resolve = async (decision: "approve" | "deny") => {
    if (!action || busy) return
    if (decision === "approve" && !canApprove) return
    setBusy(true); setErrorText(null)
    try {
      await bridge.mcp.resolveAction(action.actionId, decision, action.planHash)
      setActions(current => current.filter(a => a.actionId !== action.actionId))
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : "The decision could not be saved.")
      setBusy(false)
    }
  }

  const reviewDisclaimer = async () => {
    if (!action) return
    const ok = await requestAcknowledgement([action.targetTenantId ?? action.tenantId])
    if (ok) setDisclaimerDone(true)
  }

  const refreshScopes = async () => {
    if (!action) return
    try {
      const next = await bridge.mcp.refreshActionGates(action.actionId)
      setActions(next)
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : "Permissions could not be checked again.")
    }
  }

  const refreshAccess = async () => {
    if (!action) return
    setBusy(true); setErrorText(null)
    try {
      await bridge.auth.refreshRestoreAccess(action.targetTenantId ?? action.tenantId)
      await refreshScopes()
    } catch (failure) {
      setErrorText(failure instanceof Error ? failure.message : "Restore access could not be refreshed.")
    } finally { setBusy(false) }
  }

  const tenantLabel = mcpSafeText(action?.targetTenantName ?? action?.tenantName, 200)

  return (
    <Dialog open={!!action}>
      {action && (
        <DialogContent
          hideClose
          className="max-h-[90vh] max-w-2xl overflow-y-auto"
          data-testid="mcp-action-modal"
          onEscapeKeyDown={(event) => { event.preventDefault(); void resolve("deny") }}
          onInteractOutside={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.target as HTMLElement).tagName !== "TEXTAREA") event.preventDefault()
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-xl">
              <ShieldCheck className="h-5 w-5 text-blue-600" aria-hidden="true" />
              {action.kind === "restore" ? "Approve restore from AI client?" : "Approve backup from AI client?"}
            </DialogTitle>
            <DialogDescription>
              Review this request in TenuVault. Nothing runs unless you approve it here. This request expires in{" "}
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
            <p>
              Tenant: <strong className="text-gray-900 dark:text-gray-100">{tenantLabel}</strong>
              {action.targetTenantName && <> (copy target)</>}
              {action.mode && <> · Mode: <strong className="text-gray-900 dark:text-gray-100">{action.mode === "replace" ? "Replace in place" : "Create copies"}</strong></>}
              {action.kind === "restore" && <> · Assignments: {action.includeAssignments ? "included" : "not included"}</>}
            </p>

            {action.kind === "restore" && (
              <ul className="space-y-2">
                {action.items.map(item => (
                  <li key={`${item.folder}/${item.itemId}`} className="rounded-2xl border border-gray-200 p-3 dark:border-gray-800">
                    <p className="break-words font-medium text-gray-900 dark:text-gray-100">{mcpSafeText(item.displayName, 200)}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{item.folder} · {mcpPredictedLabel(item.predicted)}</p>
                    {item.blocker && <p className="mt-1 break-words text-xs text-red-600">{mcpSafeText(item.blocker, 300)}</p>}
                    {item.diffSummary.length > 0 && (
                      <ul className="mt-1 space-y-0.5 text-xs text-gray-600 dark:text-gray-300">
                        {item.diffSummary.slice(0, 10).map((line, index) => (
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
                {action.retryOf ? "Retry the failed items of an earlier backup." : "Start a backup now."}
                {action.excludedFolders?.length
                  ? ` Excluded folders: ${action.excludedFolders.map(f => mcpSafeText(f, 80)).join(", ")}.`
                  : " Uses the tenant's saved backup scope."}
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
                {clientId
                  ? <AddPermissions tenantId={action.targetTenantId ?? action.tenantId} clientId={clientId} missing={action.missingScopes} restoring onComplete={() => void refreshScopes()} />
                  : <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void refreshAccess()}>Refresh restore access</Button>}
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

          <div className="flex justify-end gap-2">
            <Button ref={denyRef} type="button" variant="outline" disabled={busy} onClick={() => void resolve("deny")}>Deny</Button>
            <Button type="button" disabled={!canApprove} onClick={() => void resolve("approve")}>
              {busy ? "Working" : "Approve & Execute"}
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  )
}
