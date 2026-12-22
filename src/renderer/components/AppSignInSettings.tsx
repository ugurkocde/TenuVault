import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { Loader2 } from "lucide-react"
import { Button } from "~/components/ui/button"
import { useConfirm } from "~/components/ConfirmDialog"
import { ADMIN_SESSION_MINUTES, type AppSignInState } from "../../shared/app-sign-in"
import { bridge } from "../lib/bridge"
import { useLicense } from "../lib/license"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { settingsHref } from "../lib/settings-section"
import { toast } from "../lib/toast"
import { PlanBadge } from "./UpgradeNote"

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })

/** App sign-in of one tenant: it reads with the Backup Reader, and an admin signs in only for changes. */
export function AppSignInSettings({ tenantId, onChanged }: { tenantId: string; onChanged: () => void }) {
  const [state, setState] = useState<AppSignInState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const { confirm, confirmDialog } = useConfirm()
  const { status } = useLicense()
  const license = status?.tenants.find((tenant) => tenant.tenantId === tenantId.toLowerCase())

  const load = useCallback(() => bridge.auth.appSignIn(tenantId).then(setState, () => setState(null)), [tenantId])
  // A new licence status follows every sign-in, sign-out and change of the Backup Reader's plan.
  useEffect(() => { void load() }, [load, status])
  useEffect(() => bridge.auth.onAccountsChanged((changed) => { if (changed.toLowerCase() === tenantId.toLowerCase()) void load() }), [load, tenantId])

  const run = async (work: () => Promise<AppSignInState>, done: string) => {
    setBusy(true)
    setError("")
    try {
      setState(await work())
      toast(done, "success")
      onChanged()
    } catch (failure) {
      if (!showFeaturePlanError(failure)) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const turnOn = async () => {
    const ok = await confirm({
      title: "Read this tenant with app sign-in?",
      description: `Backups, history, comparison, drift and reports use the read-only Backup Reader. You are signed out now, and TenuVault asks for an administrator only to restore or change something. That sign-in ends ${ADMIN_SESSION_MINUTES} minutes after the last change.`,
      confirmLabel: "Use app sign-in",
    })
    if (ok) await run(() => bridge.auth.setAppSignIn(tenantId, true), "App sign-in is on.")
  }

  if (!state) return null
  return (
    <section aria-label="App sign-in" className="mt-3 basis-full space-y-2 rounded-xl border border-gray-200 p-3 text-sm">
      {confirmDialog}
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto flex items-center gap-2 font-medium">App sign-in{!state.enabled && license && !state.ready && <PlanBadge feature="backupReader" />}</p>
        {state.enabled
          ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => bridge.auth.setAppSignIn(tenantId, false), "App sign-in is off. Sign in to use this tenant.")}>Turn off</Button>
          : state.ready
            ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void turnOn()}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Use app sign-in</Button>
            : <Button variant="outline" size="sm" asChild><Link to={settingsHref("background", "backup-reader")}>Set up</Link></Button>}
      </div>
      <p className="text-xs text-gray-600">
        {!state.enabled ? "Read this tenant with a certificate or managed identity instead of an administrator's session. Restores and other changes still need an administrator."
          : state.active ? "This tenant is read with its Backup Reader. Restores and other changes ask for an administrator."
            : <>The Backup Reader cannot be used now, so this tenant needs an administrator&apos;s sign-in. Check its certificate and your plan in <Link className="underline" to={settingsHref("background", "backup-reader")}>Backup Reader</Link>.</>}
      </p>
      {state.administrator && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
          <p role="status">{state.administrator.username} is signed in for changes until {time(state.administrator.until)}.</p>
          <Button variant="ghost" size="sm" disabled={busy || state.changing} onClick={() => void run(() => bridge.auth.endAdministratorSignIn(tenantId), "The administrator is signed out.")}>Sign out now</Button>
          {state.changing && <p>A change is running. You can sign out when it finishes.</p>}
        </div>
      )}
      {state.enabled && (license?.source === "tenant" || license?.source === "trial") && (
        <p className="text-xs text-gray-600">{license.source === "trial" ? "A trial" : "A license shared by your organization"} is renewed with an administrator&apos;s sign-in. TenuVault asks for one when it is due.</p>
      )}
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    </section>
  )
}
