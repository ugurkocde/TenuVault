import { uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { onboardingLink } from "./OnboardingCard"
import { planLabel } from "../../shared/plans"
import { trialName, trialKeyRefusalText } from "../../shared/trial-notices"
import { useId, useState } from "react"
import { AlertCircle, Building2, CheckCircle2, KeyRound, Loader2, Sparkles } from "lucide-react"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { Label } from "~/components/ui/label"
import type { LicenseStatus } from "../../shared/ipc"
import { bridge } from "../lib/bridge"
import { tenantLicense, tenantPlan, useLicense } from "../lib/license"
import { TenantTrialOptions, TrialKeyRefusalActions, TrialStartedRow } from "./TenantTrial"

export function firstTenantPlan(trialsEnabled?: boolean) {
  return trialsEnabled
    ? uiText("plans.connectAnEligibleTenantTo")
    : uiText("plans.connectOneTenantForFree")
}

export function LicenseKeyEntry({ onSaved }: {
  onSaved?: (status: LicenseStatus) => void
}) {
  const ui = useUiText()
  const id = useId()
  const { refresh } = useLicense()
  const [key, setKey] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const save = async (value: string) => {
    setBusy(true)
    setError("")
    try {
      const status = await bridge.license.setKey(value.trim())
      setKey("")
      onSaved?.(status)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      await refresh().catch(() => undefined)
    }
  }

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (key.trim() && !busy) void save(key)
      }}
    >
      <Label htmlFor={`${id}-key`}>{ui("plans.licenseKey")}</Label>
      <div className="flex gap-2">
        <Input
          id={`${id}-key`}
          name="license-key"
          placeholder={ui("plans.pasteTheKeyFromYour")}
          value={key}
          onChange={(event) => { setKey(event.target.value); setError("") }}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error` : `${id}-help`}
          className="font-mono"
          disabled={busy}
        />
        <Button type="submit" variant="outline" disabled={busy || !key.trim()}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <KeyRound className="mr-2 h-4 w-4" aria-hidden="true" />}
          {ui("plans.saveKey")}
        </Button>
      </div>
      {error ? (
        <Alert variant="destructive" id={`${id}-error`} role="alert">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{uiKnown(trialKeyRefusalText(error))}
            <TrialKeyRefusalActions message={error} source="key-entry-trial-key-refused" />
          </AlertDescription>
        </Alert>
      ) : (
        <p id={`${id}-help`} role="status" className="text-xs text-gray-600">
          {ui("plans.theKeyIsSavedOn")}
        </p>
      )}
    </form>
  )
}

/** Tenant trial options and a link that opens key entry. */
export function TrialOrKey({ source, onSaved, setupTenantId }: { source: string; onSaved?: (status: LicenseStatus) => void; /** The tenant the setup wizard is connecting, not saved yet. */ setupTenantId?: string }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  const link = source === "welcome" ? onboardingLink : "rounded-full px-1 text-sm font-medium text-blue-600 underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
  return (
    <div className="space-y-3">
      <div className={`flex flex-wrap gap-x-4 gap-y-1${source === "welcome" ? " justify-center" : ""}`}>
        <button type="button" className={link} aria-expanded={open} onClick={() => setOpen(!open)}>
          {ui("plans.iHaveALicenseKey")}
        </button>
      </div>
      <TenantTrialOptions setupTenantId={setupTenantId} />
      {open && (
        <div className="rounded-2xl bg-gray-50 p-4">
          <LicenseKeyEntry onSaved={onSaved} />
        </div>
      )}
    </div>
  )
}

/**
 * The plan a tenant got at sign-in, in context: Community with the trial and key next to it, or
 * the paid plan from this machine's key or shared by the tenant's organization.
 */
export function PlanContext({ tenantId }: { tenantId: string }) {
  const ui = useUiText()
  const { status } = useLicense()
  const tenant = tenantLicense(status, tenantId)
  const plan = tenantPlan(tenant)
  if (!plan) return null
  if (plan === "community") {
    return (
      <div className="space-y-3 rounded-3xl bg-gray-50 p-5 text-sm text-gray-700">
        <p className="flex items-start gap-3">
          <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-card" aria-hidden="true"><Building2 className="h-4 w-4" /></span>
          <span>
            <span className="block font-medium text-gray-900">{ui("plans.thisTenantUsesCommunityThe")}</span>
            {ui("plans.manualAndWeeklyBackupsOn")}
          </span>
        </p>
        <TrialOrKey source="setup" setupTenantId={tenantId} />
      </div>
    )
  }
  if (tenant?.source === "trial" && tenant.trial && tenant.trialEndsAt && !tenant.trialAcknowledged) return <TrialStartedRow tenant={tenant} />
  const name = uiKnown(planLabel(plan))
  return (
    <p className="flex items-center gap-3 rounded-3xl bg-green-50 px-5 py-3 text-sm text-green-900">
      {tenant?.trial ? <Sparkles className="h-4 w-4 flex-shrink-0" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />}
      {tenant?.source === "tenant"
        ? ui("plans.thisTenantUsesNameThrough", { name })
        : tenant?.trial ? ui("plans.thisTenantUsesYourPlan", { plan: uiKnown(trialName(plan)) }) : ui("plans.thisTenantUsesName", { name })}
    </p>
  )
}
