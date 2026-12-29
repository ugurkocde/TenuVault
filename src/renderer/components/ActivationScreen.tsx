import { uiSource, useUiText } from "@desktop/lib/i18n"
import { ArrowRight, DatabaseBackup, GitCompare, RotateCcw } from "lucide-react"
import { Button } from "~/components/ui/button"
import { onboardingCard, onboardingPrimary } from "./OnboardingCard"
import { OfflineCopyRecovery } from "./CopyRecovery"
import { BrandMark } from "./BrandMark"
import { useLicense } from "../lib/license"
import { firstTenantPlan, TrialOrKey } from "./PlanChoice"
import { recordSetup, WhatTenuVaultSends } from "./SetupDiagnostics"

const POINTS = [
  { icon: DatabaseBackup, text: uiSource("onboarding.backUpTheMicrosoftServices") },
  { icon: RotateCcw, text: uiSource("onboarding.restoreASinglePolicyOr") },
  { icon: GitCompare, text: uiSource("onboarding.seeWhatChangedBetweenBackups") },
]

/**
 * First run welcome, shown instead of the app while this machine has no license key, no
 * tenant licensed through its organization, no connected tenant and no setup in progress.
 *
 * Licensing is per tenant and enforced in the main process, so this screen is a guide, not a
 * lock: the plan is shown after the sign-in, when the tenant is known.
 */
export function ActivationScreen({ onSignIn }: { onSignIn: () => void }) {
  const ui = useUiText()
  const { status } = useLicense()
  return (
    <div className="tv-activation flex min-h-screen items-center justify-center bg-background px-6 py-3">
      <header className="tv-activation-header" aria-hidden="true" />
      <div className={`${onboardingCard} max-w-[640px] space-y-6 text-center`}>
        <div className="flex flex-col items-center gap-4">
          <BrandMark className="size-12" />
          <div>
            <h1 className="text-3xl font-medium tracking-tight text-gray-900">{ui("onboarding.welcomeToTenuvault")}</h1>
          </div>
        </div>

        <ul className="mx-auto w-fit space-y-3 text-left text-sm text-gray-700">
          {POINTS.map(({ icon: Icon, text }, index) => (
            <li key={index} className="flex items-center gap-3">
              <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><Icon className="h-4 w-4" /></span>
              {ui(text)}
            </li>
          ))}
        </ul>

        <div className="space-y-3">
          <p className="mx-auto max-w-md text-sm text-gray-600">{firstTenantPlan(status?.tenantTrialsEnabled)}</p>
          <Button className={onboardingPrimary} onClick={() => { recordSetup({ name: "welcome_continue" }); onSignIn() }}>
            {ui("onboarding.connectYourTenant")} <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        <div className="text-left">
          <TrialOrKey source="welcome" />
        </div>

        <details className="space-y-3 text-left text-sm">
          <summary className="cursor-pointer font-medium">{ui("settings.offlineRecovery")}</summary>
          <OfflineCopyRecovery importKey />
        </details>

        <WhatTenuVaultSends />
      </div>
    </div>
  )
}
