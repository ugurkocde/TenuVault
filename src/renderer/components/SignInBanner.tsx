import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { KeyRound, Loader2, X } from "lucide-react"
import { Link } from "react-router-dom"
import { useTenants } from "~/contexts/TenantContext"
import { suggestsBackupReader } from "../lib/backup-reader-view"
import { settingsHref } from "../lib/settings-section"
import { Button } from "~/components/ui/button"
import type { SignInRequiredEvent } from "../../shared/ipc"
import { TENUVAULT_CLIENT_ID } from "../../shared/tenant-connection"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

const promptKey = (event: SignInRequiredEvent) => `${event.tenantId.toLowerCase()} ${event.scope}`

/**
 * Shown when a background request needs the admin to sign in again (expired session,
 * Conditional Access step-up). Signing in never starts without the admin asking.
 * Prompts queue per tenant and scope, so one tenant's prompt never hides another's.
 */
export function SignInBanner({ hidden = false }: { hidden?: boolean }) {
  const ui = useUiText()
  const tenants = useTenants()
  const [queue, setQueue] = useState<SignInRequiredEvent[]>([])
  const queueRef = useRef(queue)
  const [busy, setBusy] = useState(false)
  const updateQueue = useCallback((update: (current: SignInRequiredEvent[]) => SignInRequiredEvent[]) => {
    queueRef.current = update(queueRef.current)
    setQueue(queueRef.current)
  }, [])

  useEffect(() => bridge.auth.onSignInRequired((event) =>
    updateQueue((current) => (current.some((entry) => promptKey(entry) === promptKey(event)) ? current : [...current, event]))), [updateQueue])

  useEffect(() => bridge.auth.onAccountsChanged((tenantId) =>
    updateQueue((current) => current.filter((entry) => entry.tenantId.toLowerCase() !== tenantId.toLowerCase()))), [updateQueue])

  const pending = queue[0]
  if (!pending || hidden) return null
  const others = queue.length - 1
  const resolve = () => updateQueue((current) => current.filter((entry) => promptKey(entry) !== promptKey(pending)))
  const tenant = tenants.find((t) => t.credentials?.tenantId?.toLowerCase() === pending.tenantId.toLowerCase())
  // The TenuVault app signs in again from the tenant's sign-in method settings, which also cover a consent change.
  const inSettings = pending.clientId.toLowerCase() === TENUVAULT_CLIENT_ID

  const signIn = async () => {
    setBusy(true)
    try {
      const account = await bridge.auth.reauthenticate(pending.tenantId, pending.clientId, pending.scope)
      resolve()
      // Reloading would drop the prompts still queued, so it waits for the last one.
      if (queueRef.current.length > 0) {
        toast(ui("common.signedInAsUsername2", { username: account.username }), "success")
      } else {
        toast(ui("signInBanner.signedInAsUsernameReloading", { username: account.username }), "success")
        setTimeout(() => window.location.reload(), 800)
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : ui("common.signInFailed"), "error")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="px-6 pt-5 lg:px-8">
    <div className="flex items-center gap-3 rounded-3xl bg-amber-50 py-2 pl-2 pr-2 text-sm text-amber-900">
      <span className="flex size-9 flex-shrink-0 items-center justify-center rounded-full bg-card text-amber-700" aria-hidden="true">
        <KeyRound className="h-4 w-4" />
      </span>
      <p className="flex-1">
        <span className="font-medium">{tenant?.name ?? pending.tenantId}: </span>
        {uiKnown(pending.message)}
        {inSettings && <span className="block text-xs text-amber-800">{ui("signInBanner.signInAgainInSettings")}</span>}
        {others > 0 && <span className="block text-xs text-amber-800">{ui("signInBanner.countMoreSignInsAre", { count: others })}</span>}
        {suggestsBackupReader(pending.message) && (
          <span className="block text-xs text-amber-800">
            <UiText id="signInBanner.ifThisKeepsStoppingScheduled" components={{ a: <Link to={settingsHref("background")} className="font-medium underline" /> }} />
          </span>
        )}
      </p>
      {inSettings ? (
        <Button size="sm" asChild>
          <Link to={settingsHref("signin", `sign-in-${pending.tenantId.toLowerCase()}`)}>{ui("common.signIn")}</Link>
        </Button>
      ) : (
        <Button size="sm" onClick={() => void signIn()} disabled={busy}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          {ui("common.signIn")}
        </Button>
      )}
      <button type="button" onClick={resolve} className="flex size-9 flex-shrink-0 items-center justify-center rounded-full text-amber-700 transition-colors hover:bg-amber-100" aria-label={ui("common.dismiss")}>
        <X className="h-4 w-4" />
      </button>
    </div>
    </div>
  )
}
