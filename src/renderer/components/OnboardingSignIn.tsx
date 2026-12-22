import { uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { Cloud, KeyRound } from "lucide-react"
import { cn } from "~/lib/utils"
import { OnboardingHeading, onboardingLink } from "./OnboardingCard"
import { SIGN_IN_METHODS, TENUVAULT_APP_UNAVAILABLE, type SignInMethod } from "../../shared/tenant-connection"
import { graphPermissions, type PermissionChoice } from "../../shared/services/manifest"
import { tenantPermissionPacks } from "../../shared/services/permission-packs"

const CARDS = [
  { id: "tenuvaultApp", Icon: Cloud, copy: uiSource("onboarding.anAdminApprovesAccessFor"), creates: uiSource("onboarding.addsTenuvaultToYourTenant") },
  { id: "ownApp", Icon: KeyRound, copy: uiSource("onboarding.useAnAppYourOrganization"), creates: uiSource("onboarding.usesOrCreatesAnApp") },
] as const

export type MethodAvailability = Record<"tenuvaultApp", boolean | null>

export function OnboardingSignIn({ available, choice, onChoose, appSignIn, onAppSignIn }: { available: MethodAvailability; choice: PermissionChoice; onChoose: (method: SignInMethod) => void; appSignIn: boolean; onAppSignIn: (wanted: boolean) => void }) {
  const ui = useUiText()
  const permissions = [
    {
      label: SIGN_IN_METHODS.tenuvaultApp,
      names: [...new Set(tenantPermissionPacks(choice, { azure: false, audit: false }).flatMap(pack => pack.scopes))],
    },
    { label: SIGN_IN_METHODS.ownApp, names: graphPermissions(choice, "delegated") },
  ]
  const tenuvaultUnavailable = available.tenuvaultApp === false
  return <section className="space-y-6" aria-labelledby="setup-step--2">
    <OnboardingHeading id="setup-step--2" title={ui("onboarding.howDoYouWantTo")} subtitle={ui("onboarding.chooseHowTenuvaultGetsAccess")} />
    {tenuvaultUnavailable && (
      <p role="status" className="rounded-xl border border-border bg-muted/50 px-4 py-2.5 text-center text-sm text-muted-foreground">
        {ui("onboarding.theTenuvaultAppIsTemporarily")}
      </p>
    )}
    <div className="grid gap-4 @2xl:grid-cols-2">
      {CARDS.map(({ id, Icon, copy, creates }) => {
        const title = uiKnown(SIGN_IN_METHODS[id])
        const enabled = id === "ownApp" || available[id] === true
        const pending = id === "tenuvaultApp" && available[id] === null
        return <button key={id} data-sign-in-method={id} type="button" aria-label={ui("onboarding.chooseTitle", { title })} aria-describedby={`setup-method-${id}`}
          disabled={!enabled} onClick={() => onChoose(id)}
          className="flex min-w-0 flex-col items-start gap-3 rounded-2xl border border-border bg-background p-5 text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring enabled:hover:border-muted-foreground enabled:hover:bg-secondary/60 disabled:opacity-60">
          <span className="flex size-11 items-center justify-center rounded-full bg-secondary text-foreground"><Icon className="size-5" aria-hidden="true" /></span>
          <span className="text-base font-medium text-foreground">{title}</span>
          <span id={`setup-method-${id}`} className="flex flex-1 flex-col gap-3 text-muted-foreground">
            <span>{ui(copy)}</span>
            <span className="mt-auto text-xs">{enabled ? ui(creates) : pending ? ui("onboarding.checkingAvailability") : uiKnown(TENUVAULT_APP_UNAVAILABLE)}</span>
          </span>
        </button>
      })}
    </div>
    <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-border bg-background p-4 text-left text-sm has-[:checked]:border-foreground">
      <input type="checkbox" className="mt-0.5 h-4 w-4" checked={appSignIn} onChange={(event) => onAppSignIn(event.target.checked)} />
      <span>
        <span className="block font-medium text-foreground">{ui("onboarding.thenReadWithAppSign")}</span>
        <span className="block text-muted-foreground">{ui("onboarding.useACertificateOrManaged")}</span>
      </span>
    </label>
    <details data-exact-permissions className="group">
      <summary className={cn("cursor-pointer text-center", onboardingLink)}>{ui("onboarding.showTheExactPermissions")}</summary>
      <div className="mt-2 hidden max-h-56 gap-4 group-open:grid overflow-y-auto text-left rounded-xl border border-border p-3 text-sm text-gray-600 @2xl:grid-cols-2" tabIndex={0} role="region" aria-label={ui("onboarding.backupPermissionsByConnectionMethod")}>
        {permissions.map(({ label, names }) => <div key={label} className="min-w-0">
          <h3 className="font-medium text-gray-900">{uiKnown(label)}</h3>
          <ul>{names.map(name => <li key={name} className="break-words">{name}</li>)}</ul>
        </div>)}
      </div>
    </details>
  </section>
}
