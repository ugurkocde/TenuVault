import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { Button } from "~/components/ui/button"
import type { PackConsentPlan } from "../../shared/pack-consent"
import {
  ORGANIZATION_RENEWAL_NOTICE,
  OWN_APP_UPGRADE,
  SIGN_IN_METHODS,
  TENUVAULT_APP_UNAVAILABLE,
  connectionNeedsMethod,
  ownAppSwitchMessage,
  type TenantConnection,
} from "../../shared/tenant-connection"
import { bridge } from "../lib/bridge"
import { useLicense } from "../lib/license"
import { toast } from "../lib/toast"
import { AppSignInSettings } from "./AppSignInSettings"
import { ChooseSignInMethodCard, OwnAppSwitchDialog } from "./ChooseSignInMethodCard"
import { TenuVaultConsent } from "./TenuVaultConsent"

export function TenantConnectionSettings({ tenantId, clientId, initialPack, onChanged, onAccountsChanged }: {
  tenantId: string
  clientId: string
  initialPack?: string
  onChanged: (clientId: string) => void
  /** Who is signed in changed, but not the app registration. */
  onAccountsChanged?: () => void
}) {
  const ui = useUiText()
  const [connection, setConnection] = useState<TenantConnection | null>(null)
  const [consent, setConsent] = useState<PackConsentPlan | null>(null)
  const [tenuvaultAvailable, setTenuvaultAvailable] = useState<boolean | null>(null)
  const { status } = useLicense()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let current = true
    setConsent(null)
    setTenuvaultAvailable(null)
    void bridge.auth.connection(tenantId).then(async value => {
      if (!current) return
      setConnection(value)
      // Tenants connected before 0.6 have a legacy record and switch the same way: the switch adopts them.
      if (value) {
        const [available, plan] = await Promise.all([
          bridge.auth.tenuvaultAppAvailable?.().catch(() => false) ?? Promise.resolve(false),
          bridge.auth.packConsentPlan?.(tenantId).catch(() => null) ?? Promise.resolve(null),
        ])
        if (current) {
          setTenuvaultAvailable(available === true)
          setConsent(plan ?? null)
        }
      }
    }).catch(() => undefined)
    return () => { current = false }
  }, [tenantId, clientId])

  const tenantLicense = status?.tenants.find(tenant => tenant.tenantId === tenantId.toLowerCase())

  if (!connection) return null

  if (connectionNeedsMethod(connection)) {
    return (
      <div className="mt-3">
        <ChooseSignInMethodCard
          tenantId={tenantId}
          initialPack={initialPack}
          consent={consent}
          tenuvaultAppAvailable={tenuvaultAvailable}
          onChanged={result => {
            setConnection(result.connection)
            onChanged(result.connection.clientId)
          }}
        />
      </div>
    )
  }

  // A legacy record keeps the client ID from the upgrade; the profile has the registration in use.
  const currentClientId = connection.origin === "legacy" ? clientId : connection.clientId
  const tenuvaultReady = tenuvaultAvailable === true && Boolean(consent?.packs.length)
  const tenuvaultUnavailable = tenuvaultAvailable === false || (tenuvaultAvailable === true && consent !== null && !consent.packs.length)

  return (
    <div className="mt-2 flex scroll-mt-4 flex-wrap items-center gap-2">
      <p className="text-xs text-gray-500">{ui("tenantConnectionSettings.signInMethodMethod", { method: uiKnown(SIGN_IN_METHODS[connection.method!]) })}</p>
      {tenuvaultReady && consent && (
        <TenuVaultConsent
          key={`${tenantId}/${initialPack ?? ""}`}
          tenantId={tenantId}
          plan={consent}
          initialPack={initialPack}
          active={connection.method === "tenuvaultApp"}
          label={connection.method === "tenuvaultApp" ? ui("common.reviewPermissionPacks") : ui("common.useTenuvaultApp")}
          onChanged={result => {
            setConnection(result.connection)
            onChanged(result.connection.clientId)
            toast(ui("common.tenuvaultAppPermissionsVerified"), "success")
          }}
        />
      )}
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {connection.method === "tenuvaultApp" ? uiKnown(OWN_APP_UPGRADE) : ui("tenantConnectionSettings.changeAppRegistration")}
      </Button>
      {tenuvaultUnavailable && (
        <p role="status" className="basis-full text-xs text-muted-foreground">{uiKnown(TENUVAULT_APP_UNAVAILABLE)}</p>
      )}
      <AppSignInSettings tenantId={tenantId} onChanged={() => onAccountsChanged?.()} />
      {tenantLicense?.organizationRenewalPending && <p role="status" className="basis-full text-sm text-gray-600">{uiKnown(ORGANIZATION_RENEWAL_NOTICE)}</p>}
      <OwnAppSwitchDialog
        open={open}
        onOpenChange={setOpen}
        tenantId={tenantId}
        currentClientId={currentClientId}
        title={connection.method === "tenuvaultApp" ? uiKnown(OWN_APP_UPGRADE) : ui("tenantConnectionSettings.changeAppRegistration")}
        description={ui("common.signInWithYourOwn")}
        onSwitched={result => {
          setConnection(result.connection)
          onChanged(result.connection.clientId)
          toast(ownAppSwitchMessage(result), "success")
        }}
      />
    </div>
  )
}
