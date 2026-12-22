import { useCallback, useEffect, useState } from "react"
import { ADMIN_SESSION_MINUTES, type AppSignInState } from "../../shared/app-sign-in"
import { bridge } from "./bridge"
import type { useUiText } from "./i18n"
import { useLicense } from "./license"

/** App sign-in of one tenant, or null until it is known. Every card that shows it stays current. */
export function useAppSignIn(tenantId: string) {
  const { status } = useLicense()
  const [known, setKnown] = useState<{ tenantId: string; state: AppSignInState } | null>(null)
  const setState = useCallback((state: AppSignInState) => setKnown({ tenantId, state }), [tenantId])

  // A new licence status follows every sign-in, sign-out and change of the Backup Reader.
  useEffect(() => {
    if (!tenantId) return
    // A slow answer for the tenant shown before must not replace this tenant's state.
    let current = true
    const load = () => bridge.auth.appSignIn(tenantId).then((state) => { if (current) setKnown({ tenantId, state }) }, () => { if (current) setKnown(null) })
    void load()
    const stop = bridge.auth.onAccountsChanged((changed) => { if (changed.toLowerCase() === tenantId.toLowerCase()) void load() })
    return () => { current = false; stop() }
  }, [tenantId, status])

  return { state: known?.tenantId === tenantId ? known.state : null, setState }
}

/** What an admin confirms before app sign-in signs them out. */
export const appSignInPrompt = (ui: ReturnType<typeof useUiText>) => ({
  title: ui("settings.readThisTenantWithApp"),
  description: ui("settings.backupsHistoryComparisonDriftAnd", { minutes: ADMIN_SESSION_MINUTES }),
  confirmLabel: ui("settings.useAppSignIn"),
})
