import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { Loader2 } from "lucide-react"
import { onboardingLink } from "./OnboardingCard"
import { Input } from "~/components/ui/input"
import { bridge } from "../lib/bridge"

export function OtherTenant({ tenant, onChange, disabled, expectedTenant }: {
  tenant: string
  onChange: (tenant: string) => void
  disabled: boolean
  expectedTenant?: string
}) {
  const ui = useUiText()
  return <details className="text-sm text-gray-700">
    <summary className={`cursor-pointer ${onboardingLink}`}>
      {expectedTenant ? ui("onboarding.connectionDetails") : ui("onboarding.differentTenant")}
    </summary>
    <label className="mx-auto mt-3 block max-w-md space-y-1 text-left">
      <span>{expectedTenant ? ui("onboarding.tenantId") : ui("onboarding.tenantIdOrDomain")}</span>
      <Input id={expectedTenant ? undefined : "setup-tenant"} value={tenant} onChange={event => onChange(event.target.value)} placeholder="contoso.onmicrosoft.com"
        disabled={disabled} readOnly={Boolean(expectedTenant)} spellCheck={false} autoComplete="off" />
    </label>
  </details>
}

export function BrowserSignInWait({ kind, cancel, cancelling = false }: {
  kind: "signin" | "setup" | "consent"
  cancel: () => void
  cancelling?: boolean
}) {
  const ui = useUiText()
  const [message, setMessage] = useState("")
  const reopen = async () => {
    try {
      setMessage(await bridge.auth.reopenSignIn(kind) ? "" : ui("onboarding.thisBrowserSessionIsNo"))
    } catch {
      setMessage(ui("onboarding.theBrowserCouldNotBe"))
    }
  }
  return <div className="space-y-4 text-center text-sm text-muted-foreground">
    <div role="status" className="space-y-3">
      <Loader2 className="mx-auto size-8 motion-safe:animate-spin" aria-hidden="true" />
      <p>{kind === "consent" ? ui("onboarding.finishApprovingAccessInYour") : ui("onboarding.finishSigningInInYour")}</p>
    </div>
    <div className="flex flex-wrap items-center justify-center gap-4">
      <button type="button" className={onboardingLink} onClick={() => void reopen()}>{ui("onboarding.openTheBrowserAgain")}</button>
      <button type="button" className={onboardingLink} onClick={cancel} disabled={cancelling}>{cancelling ? ui("common.cancelling") : ui("common.cancel")}</button>
    </div>
    {message && <p role="status">{uiKnown(message)}</p>}
  </div>
}
