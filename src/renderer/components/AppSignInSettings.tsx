import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { Loader2 } from "lucide-react"
import { Button } from "~/components/ui/button"
import { useConfirm } from "~/components/ConfirmDialog"
import { ADMIN_SESSION_MINUTES, type AppSignInState } from "../../shared/app-sign-in"
import { uiKnown, uiLocale, UiText, useUiText } from "../lib/i18n"
import { bridge } from "../lib/bridge"
import { useLicense } from "../lib/license"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { settingsHref } from "../lib/settings-section"
import { toast } from "../lib/toast"
import { PlanBadge } from "./UpgradeNote"

const time = (iso: string) => new Date(iso).toLocaleTimeString(uiLocale(), { hour: "2-digit", minute: "2-digit" })

/** App sign-in of one tenant: it reads with the Backup Reader, and an admin signs in only for changes. */
export function AppSignInSettings({ tenantId, onChanged }: { tenantId: string; onChanged: () => void }) {
  const ui = useUiText()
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
      title: ui("settings.readThisTenantWithApp"),
      description: ui("settings.backupsHistoryComparisonDriftAnd", { minutes: ADMIN_SESSION_MINUTES }),
      confirmLabel: ui("settings.useAppSignIn"),
    })
    if (ok) await run(() => bridge.auth.setAppSignIn(tenantId, true), ui("settings.appSignInIsOn"))
  }

  if (!state) return null
  return (
    <section aria-label={ui("settings.appSignIn")} className="mt-3 basis-full space-y-2 rounded-xl border border-gray-200 p-3 text-sm">
      {confirmDialog}
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto flex items-center gap-2 font-medium">{ui("settings.appSignIn")}{!state.enabled && license && !state.ready && <PlanBadge feature="backupReader" />}</p>
        {state.enabled
          ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => bridge.auth.setAppSignIn(tenantId, false), ui("settings.appSignInIsOff"))}>{ui("common.turnOff")}</Button>
          : state.ready
            ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void turnOn()}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{ui("settings.useAppSignIn")}</Button>
            : <Button variant="outline" size="sm" asChild><Link to={settingsHref("background", "backup-reader")}>{ui("settings.setUp")}</Link></Button>}
      </div>
      <p className="text-xs text-gray-600">
        {!state.enabled ? ui("settings.readThisTenantWithA")
          : state.active ? ui("settings.thisTenantIsReadWith")
            : <UiText id="settings.theBackupReaderCannotBe" components={{ a: <Link className="underline" to={settingsHref("background", "backup-reader")} /> }} />}
      </p>
      {state.administrator && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
          <p role="status" className="mr-auto break-words">{ui("settings.usernameIsSignedInFor", { username: state.administrator.username, time: time(state.administrator.until) })}</p>
          <Button variant="outline" size="sm" disabled={busy || state.changing} onClick={() => void run(() => bridge.auth.endAdministratorSignIn(tenantId), ui("settings.theAdministratorIsSignedOut"))}>{ui("settings.signOutNow")}</Button>
          {state.changing && <p className="basis-full">{ui("settings.aChangeIsRunning")}</p>}
        </div>
      )}
      {state.enabled && (license?.source === "tenant" || license?.source === "trial") && (
        <p className="text-xs text-gray-600">{license.source === "trial" ? ui("settings.aTrialIsRenewedWith") : ui("settings.aLicenseSharedByYour")}</p>
      )}
      {error && <p role="alert" className="text-xs text-red-700">{uiKnown(error)}</p>}
    </section>
  )
}
