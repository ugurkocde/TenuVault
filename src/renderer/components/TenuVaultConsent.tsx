import { useId, useState, type ReactNode } from "react"
import { Check } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "~/components/ui/dialog"
import { NOT_ACTIVE_ISSUE, type PackConsentAction, type PackConsentPlan, type PackConsentResult } from "../../shared/pack-consent"
import { TENUVAULT_APP_UNAVAILABLE, type ConnectionSwitchResult } from "../../shared/tenant-connection"
import type { ModuleId } from "../../shared/services/modules"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

export function TenuVaultConsent({ tenantId, plan, active, label, variant = "outline", icon, initialPack, onChanged, restore, onRestoreVerified, storage }: {
  tenantId: string
  storage?: { wizardId?: string; onVerified: () => void }
  plan: PackConsentPlan
  active: boolean
  label?: string
  variant?: "default" | "outline"
  icon?: ReactNode
  restore?: { id: ModuleId; label: string }
  onRestoreVerified?: () => void
  initialPack?: string
  onChanged?: (result: ConnectionSwitchResult) => void
}) {
  const [currentPlan, setCurrentPlan] = useState(plan)
  const requestedPack = plan.packs.find(pack => pack.id === initialPack)?.id
  const [open, setOpen] = useState(Boolean(requestedPack))
  const [selected, setSelected] = useState(requestedPack ?? "")
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [results, setResults] = useState<Record<string, PackConsentResult>>({})
  const [signInNeedsApproval, setSignInNeedsApproval] = useState(false)
  const [error, setError] = useState<string>()
  const restoreHeading = useId()
  const restoreRows = active && !restore && !storage ? currentPlan.restore : undefined
  const pack = currentPlan.packs.find(pack => pack.id === selected) ?? currentPlan.packs[0]!
  const result = results[pack.id]
  const pending = result?.status === "waiting" || result?.status === "handoff" || result?.status === "received"
  const packSignInRequired = result?.status === "waiting" && result.issue?.code === "sign_in_required"
  // Microsoft confirmed the approval and the main process waits up to 3 minutes for it to reach a new token.
  const notActive = result?.status === "waiting" && result.issue?.code === NOT_ACTIVE_ISSUE.code
  const applying = busy && checking && (result?.status === "received" || notActive)
  const requestAvailable = (signInNeedsApproval && result?.status !== "verified") ||
    (result?.status === "waiting" && result.issue?.code === "AADSTS90095")

  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast(`Copied ${label}.`, "success")
    } catch {
      toast(`Could not copy ${label}.`, "error")
    }
  }

  const openPlan = async () => {
    setBusy(true)
    try {
      const fresh = restore || storage ? plan : await bridge.auth.packConsentPlan(tenantId)
      if (!fresh?.packs.length) {
        toast(TENUVAULT_APP_UNAVAILABLE, "error")
        return
      }
      setCurrentPlan(fresh)
      setSelected("")
      setResults({})
      setSignInNeedsApproval(false)
      setError(undefined)
      setOpen(true)
    } catch {
      toast("Could not read the permission packs. Try again.", "error")
    } finally {
      setBusy(false)
    }
  }

  const refreshPlan = async () => {
    try {
      const fresh = await bridge.auth.packConsentPlan(tenantId)
      if (fresh?.packs.length) {
        setCurrentPlan(fresh)
        return
      }
    } catch {
      // The dialog can be reopened to try the refresh again.
    }
    toast("Could not refresh restore access. Reopen Review permission packs to check again.", "error")
  }

  const consent = async (action: PackConsentAction) => {
    setBusy(true)
    setChecking(action === "check" || (action === "request" && packSignInRequired))
    setError(undefined)
    try {
      const response = storage ? await bridge.auth.azureStoragePackConsent(tenantId, pack.id, action, storage.wizardId)
        : restore ? await bridge.auth.restorePackConsent(tenantId, restore.id, action) : await bridge.auth.packConsent(tenantId, pack.id, action)
      const updated = { ...results, [pack.id]: response }
      setResults(updated)
      if (storage && response.status === "verified") {
        const next = currentPlan.packs.find(option => updated[option.id]?.status !== "verified")
        if (next) setSelected(next.id)
        else {
          setOpen(false)
          storage.onVerified()
        }
      }
      if (restore && (action === "check" || action === "request") && response.status === "verified") {
        setOpen(false)
        onRestoreVerified?.()
      }
    } catch {
      setResults(previous => ({ ...previous, [pack.id]: { status: "error", issue: { code: "unavailable", message: "Could not open this permission request. Try again." } } }))
    } finally {
      setBusy(false)
      setChecking(false)
    }
  }

  const signIn = async () => {
    setBusy(true)
    setError(undefined)
    setSignInNeedsApproval(false)
    try {
      const outcome = await bridge.auth.switchConnection(tenantId, { method: "tenuvaultApp" })
      if ("error" in outcome) {
        const needsApproval = outcome.error.code === "AADSTS90095"
        setSignInNeedsApproval(needsApproval)
        setError(needsApproval
          ? "Choose a permission pack and select Request approval. (AADSTS90095)"
          : outcome.error.code === "graph_forbidden" ? `Your role can't do this. ${outcome.error.message}`
          : outcome.error.code === "AADSTS65001" ? `Permission not granted. ${outcome.error.message}` : outcome.error.message)
        return
      }
      onChanged?.(outcome.result)
      setOpen(false)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "TenuVault could not verify the permissions. Try again.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}>
      <DialogTrigger asChild>
        <Button variant={variant} size="sm" className={restore ? "transition-none" : undefined} disabled={busy} onClick={event => {
          event.preventDefault()
          void openPlan()
        }}>
          {icon}
          {label ?? (storage ? "Review Azure permission packs" : restore ? `Allow restore for ${restore.label}` : active ? "Review permission packs" : "Use TenuVault app")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{storage ? "Azure storage permissions" : restore ? `Allow restore for ${restore.label}` : active ? "TenuVault app permissions" : "Switch to the TenuVault app"}</DialogTitle>
          <DialogDescription>{storage ? "Verify both Azure permission packs with the account you use in TenuVault. An administrator can approve each pack in Microsoft Entra." : restore ? "Approve this service’s restore permissions. If another administrator approves them, send them the consent link."  : "Review the permission packs for the services and storage this tenant uses. An administrator can approve each pack in Microsoft Entra."}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block text-sm font-medium">
            Permission pack
            <select disabled={busy || Boolean(restore)} value={pack.id} onChange={event => { setSelected(event.target.value); setError(undefined) }} className="mt-1 w-full rounded-md border bg-background px-3 py-2">
              {currentPlan.packs.map(option => <option key={option.id} value={option.id}>{option.label}{storage && results[option.id]?.status === "verified" ? " (verified)" : ""}</option>)}
            </select>
          </label>
          <details className="rounded-md border px-3 py-2 text-sm">
            <summary className="cursor-pointer font-medium">Permissions in this pack ({pack.scopes.length})</summary>
            <p className="mt-2 max-h-32 overflow-y-auto break-words text-xs text-gray-600">{pack.scopes.join(", ")}</p>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void consent("open")}>Open admin consent</Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void consent("handoff")}>Send to my admin</Button>
            {requestAvailable && <Button variant="outline" size="sm" disabled={busy} onClick={() => void consent("request")}>Request approval</Button>}
          </div>
          {applying && <div role="status" className="space-y-1 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800">
            <p className="font-medium">Waiting for Microsoft to apply the approval</p>
            <p>This can take up to 3 minutes. TenuVault requests a new sign-in token to verify access. Cancel request stops only this check. The approval stays saved.</p>
          </div>}
          {!applying && (result?.status === "waiting" || result?.status === "handoff") && <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800">
            <p className="font-medium" role="status">{notActive ? "Permissions added, not active yet" : packSignInRequired ? "Sign-in required" : "Waiting for approval"}</p>
            <p>{result.status === "waiting" && result.issue ? result.issue.message : "After your administrator approves the pack, select Check again."}</p>
            {result.status === "handoff" && <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void copy(result.url, "consent link")}>Copy link</Button>
              <Button variant="outline" size="sm" onClick={() => void copy(result.message, "message for your administrator")}>Copy message for admin</Button>
            </div>}
          </div>}
          {result?.status === "verified" && <p role="status" className="text-sm text-gray-600">Permissions verified for {pack.label}.</p>}
          {!applying && result?.status === "received" && <p role="status" className="text-sm text-gray-600">Microsoft returned a consent confirmation. Select Check again to verify the permissions. Microsoft can take a few minutes to apply it, and TenuVault waits for it.</p>}
          {result?.status === "error" && <p role="alert" className="text-sm text-destructive">{result.issue.message}</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        {Boolean(restoreRows?.length) && <section aria-labelledby={restoreHeading} className="space-y-2 border-t pt-4">
          <h3 id={restoreHeading} className="text-sm font-semibold">Restore access</h3>
          <p className="text-xs text-muted-foreground">Optional. Allow write access per service here or when you first restore.</p>
          <ul className="space-y-1.5">
            {restoreRows?.map(({ service, label, pack, granted }) => <li key={service} className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl bg-gray-50 px-3 py-2 text-sm">
              <span className="font-medium">{pack.label}</span>
              <div className="flex items-center gap-2 text-xs text-gray-600">
                {granted ? <><Check className="size-4 text-green-700" aria-hidden="true" />Allowed</> : <>
                  <span>Not allowed</span>
                  <TenuVaultConsent tenantId={tenantId} plan={{ packs: [pack] }} active
                    label="Allow restore" restore={{ id: service, label }} onRestoreVerified={() => void refreshPlan()} />
                </>}
              </div>
            </li>)}
          </ul>
        </section>}
        <DialogFooter>
          <Button variant="outline" onClick={() => {
            if (busy) void bridge.auth.cancelSignIn()
            else setOpen(false)
          }}>{busy ? "Cancel request" : "Close"}</Button>
          {(pending || restore || storage) && <Button variant={restore || storage ? "default" : "outline"} disabled={busy} onClick={() => void consent("check")}>{busy && (restore || storage) ? "Checking" : "Check again"}</Button>}
          {(packSignInRequired || (!restore && !storage)) && <Button disabled={busy} onClick={() => void (packSignInRequired ? consent("request") : signIn())}>{busy ? "Waiting for Microsoft" : "Sign in"}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
