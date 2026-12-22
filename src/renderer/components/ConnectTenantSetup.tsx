import { uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { onboardingLink, onboardingPrimary, onboardingSecondary } from "./OnboardingCard"
import { BrowserSignInWait, OtherTenant } from "./OnboardingConnection"
import { DEFAULT_SETUP_CHOICE, type PermissionChoice } from "../../shared/services/manifest"
import { useEffect, useRef, useState } from "react"
import { AlertCircle, Building2, Check, HardDrive, KeyRound, Loader2, Send, ShieldCheck, UserCheck } from "lucide-react"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { Button } from "~/components/ui/button"
import { APP_REGISTRATION_GUIDE_URL, MANUAL_APP_REGISTRATION_URL, setupHandoffText, suggestsCreatingByHand } from "../../shared/app-registration"
import type { RegistrationResult, SetupProgress } from "../../shared/ipc"
import { bridge } from "../lib/bridge"
import { consentRoles, PermissionList, SetupScriptCard } from "./TenantSignInForm"
import { SetupCallLink } from "./SetupCallLink"
import { recordSetup } from "./SetupDiagnostics"
import { SignInRecoveryPanel, useWaitedLong } from "./SignInRecovery"

// i18n-ignore: compared with the message of the main process
const CANCELLED = "Sign-in cancelled."

/** What the admin lets in, answered before the button: where it lives, what it may do, what it keeps. */
const REASONS = [
  { icon: Building2, title: uiSource("onboarding.itLivesInYourTenant"), text: uiSource("onboarding.setupCreatesOneAppRegistration") },
  { icon: UserCheck, title: uiSource("onboarding.itActsOnlyAsYou"), text: uiSource("onboarding.delegatedPermissionsOnlyTenuvaultActs") },
  { icon: ShieldCheck, title: uiSource("onboarding.noSecretToProtect"), text: uiSource("onboarding.noClientSecretAndNo") },
  { icon: HardDrive, title: uiSource("onboarding.backupsStayWithYou"), text: uiSource("onboarding.onThisComputerOrIn") },
] as const

const PHASES: readonly SetupProgress["phase"][] = ["signingIn", "registration", "consent", "publishing"]

/**
 * The Connect step: primary action to sign the admin in and create the tenant's app registration
 * through Microsoft Graph, an upfront secondary action for an existing app registration, and the
 * remaining fallback routes (another administrator, manual creation, the setup script) below.
 */
export function ConnectTenantSetup({ onManual, onRegistered, onRunningChange, choice = DEFAULT_SETUP_CHOICE, expectedTenant, setupFile }: {
  choice?: PermissionChoice
  expectedTenant?: string
  onRunningChange?: (running: boolean) => void
  setupFile?: React.ReactNode
  /** Continue with IDs the admin already has, on the Sign in step. */
  onManual: () => void
  /** The app registration exists; the caller signs the admin in to it. */
  onRegistered: (result: RegistrationResult) => void
}) {
  const ui = useUiText()
  const [tenant, setTenant] = useState(expectedTenant ?? "")
  const [running, setRunning] = useState(false)
  const [phase, setPhase] = useState<SetupProgress["phase"]>("signingIn")
  const [reused, setReused] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState("")
  // Whether the message is the error a setup attempt ended with. A cancel or a copy that failed
  // says nothing about the setup, so it does not offer the setup call.
  const [attemptFailed, setAttemptFailed] = useState(false)
  const [script, setScript] = useState(false)
  const [manualGuide, setManualGuide] = useState(false)
  const [copied, setCopied] = useState(false)
  const busy = useRef(false)
  // Try again in the recovery panel: the cancelled setup starts once more when it has ended.
  const restart = useRef(false)
  const [retrying, setRetrying] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Microsoft answered and the setup sign-in is completed: the browser step, and the panel, are over.
  const [completing, setCompleting] = useState(false)
  const waitedLong = useWaitedLong(running && phase === "signingIn" && !completing, attempt)

  useEffect(() => bridge.setup.onProgress((value) => {
    setPhase(value.phase)
    setCompleting(value.phase === "signingIn" && Boolean(value.completing))
    if (value.reused) setReused(true)
  }), [])

  const start = async (again = false) => {
    if (busy.current) return
    busy.current = true
    // A restart from the recovery panel is the same route, not a new choice.
    if (!again) recordSetup({ name: "setup_route", props: { route: "auto" } })
    setAttempt((value) => value + 1)
    setRunning(true)
    onRunningChange?.(true)
    setCancelling(false)
    setError("")
    setAttemptFailed(false)
    setReused(false)
    setPhase("signingIn")
    setCompleting(false)
    let restartNow = false
    try {
      onRegistered(await bridge.setup.createRegistration({ ...(tenant.trim() ? { tenant: tenant.trim() } : {}), choice }))
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      restartNow = message === CANCELLED && restart.current
      // Cancelling is the admin's own choice, not something to report back to them.
      if (message !== CANCELLED) {
        setError(message)
        setAttemptFailed(true)
      }
    } finally {
      busy.current = false
      restart.current = false
      setRunning(false)
      onRunningChange?.(false)
      setRetrying(false)
    }
    if (restartNow) void start(true)
  }

  const cancel = async () => {
    setCancelling(true)
    try {
      await bridge.setup.cancelCreateRegistration()
    } catch (caught) {
      setCancelling(false)
      setError(caught instanceof Error ? caught.message : String(caught))
      setAttemptFailed(false)
    }
  }

  // Cancels only the browser wait and starts again. When the sign-in has already come back, the main
  // process has nothing to cancel and says so: the setup goes on and nothing restarts.
  const tryAgain = async () => {
    restart.current = true
    setRetrying(true)
    try {
      if (await bridge.setup.cancelSignIn()) return
      restart.current = false
      setRetrying(false)
    } catch (caught) {
      restart.current = false
      setRetrying(false)
      setError(caught instanceof Error ? caught.message : String(caught))
      setAttemptFailed(false)
    }
  }

  const copyHandoff = async () => {
    setError("")
    setAttemptFailed(false)
    recordSetup({ name: "setup_route", props: { route: "handoff" } })
    try {
      await navigator.clipboard.writeText(setupHandoffText(choice))
      setCopied(true)
    } catch (caught) {
      // The copy can fail after a setup attempt that started meanwhile has failed.
      setError(ui("common.couldNotCopyError", { error: uiKnown(caught instanceof Error ? caught.message : String(caught)) }))
      setAttemptFailed(false)
    }
  }

  const steps = [
    ui("onboarding.signInWithMicrosoftIn"),
    reused ? ui("onboarding.useTheAppRegistrationThis") : ui("onboarding.createTheAppRegistration"),
    reused ? ui("onboarding.checkItsAdminConsent") : ui("onboarding.grantAdminConsent"),
    ui("onboarding.waitUntilMicrosoftAcceptsSign"),
  ]
  const current = PHASES.indexOf(phase)
  // The setup and the setup script sign in through the same Microsoft app. Where the tenant blocks
  // it, creating the app registration in the Entra admin center is the route that still works.
  const openManualGuide = () => setManualGuide(true)
  const manual = () => {
    recordSetup({ name: "setup_route", props: { route: "manual" } })
    onManual()
  }
  const toggleScript = () => {
    if (!script) recordSetup({ name: "setup_route", props: { route: "script" } })
    setScript(!script)
  }

  return (
    <div data-tenant-connect className="space-y-4 text-center text-sm text-muted-foreground">
      <div className="min-w-0 space-y-2">
        {!running && <p>{ui("onboarding.tenuvaultCreatesAnAppRegistration")}</p>}

        {error && (
          <Alert variant="destructive" role="alert">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              <p>{uiKnown(error)}</p>
              {suggestsCreatingByHand(error) && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={openManualGuide}>{ui("common.createItByHand")}</Button>
                  <Button type="button" variant="ghost" size="sm" onClick={manual}>{ui("onboarding.iAlreadyHaveAnApp")}</Button>
                </div>
              )}
              {attemptFailed && <SetupCallLink source="setup-error" variant="hint" className="mt-3" />}
            </AlertDescription>
          </Alert>
        )}

        {running ? (
          <div className="space-y-4 pt-3">
            {phase === "signingIn" && !completing ? (
              <BrowserSignInWait kind="setup" cancel={() => void cancel()} cancelling={cancelling} />
            ) : (
              <>
                <div role="status" className="space-y-3">
                  <Loader2 className="mx-auto size-8 motion-safe:animate-spin" aria-hidden="true" />
                  <p>{completing ? ui("onboarding.completingSignIn") : phase === "publishing" ? ui("onboarding.microsoftMayTakeUpTo") : steps[current]}</p>
                </div>
                <button type="button" className={onboardingLink} onClick={() => void cancel()} disabled={cancelling}>{cancelling ? ui("common.cancelling") : ui("common.cancel")}</button>
              </>
            )}
            {setupFile}
            {waitedLong && <SignInRecoveryPanel choice={choice} kind="setup" onTryAgain={() => void tryAgain()} retrying={retrying} />}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-2">
              <Button type="button" className={onboardingPrimary} onClick={() => void start()}>
                <KeyRound className="size-4" aria-hidden="true" />
                {error ? ui("common.tryAgain") : ui("onboarding.setUpWithMicrosoftSign")}
              </Button>
              <p className="mx-auto max-w-md text-xs">
                {ui("onboarding.microsoftWillAskYouTo")}
              </p>
            </div>
            <div className="space-y-1.5 pt-1">
              <Button type="button" variant="outline" className={onboardingSecondary} onClick={manual}>
                {ui("onboarding.iAlreadyHaveAnApp")}
              </Button>
              <p className="mx-auto max-w-md text-xs">
                {ui("onboarding.graphCommandLineToolsBlocked")}
              </p>
            </div>
            <OtherTenant tenant={tenant} onChange={setTenant} disabled={running} expectedTenant={expectedTenant} />
          </div>
        )}

      </div>
      {!running && <>
        <details open={manualGuide || script || copied || undefined} className="space-y-3">
          <summary className={`cursor-pointer ${onboardingLink}`}>{ui("onboarding.cantSignInAsAn")}</summary>
          <div className="flex flex-wrap justify-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={running} onClick={() => void copyHandoff()}>
              {copied ? <Check className="mr-2 h-4 w-4" aria-hidden="true" /> : <Send className="mr-2 h-4 w-4" aria-hidden="true" />}
              {copied ? ui("common.copied") : ui("onboarding.copyInstructionsForMyAdmin")}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={running} onClick={openManualGuide}>{ui("common.createItByHand")}</Button>
            <Button type="button" variant="ghost" size="sm" disabled={running} onClick={toggleScript} aria-expanded={script}>
              {ui("onboarding.useTheSetupScriptInstead")}
            </Button>
          </div>
          {setupFile}
          {copied && (
            <p role="status" className="text-xs text-gray-600">
              {ui("onboarding.sendTheInstructionsToYourEntra")}
            </p>
          )}
          {manualGuide && <section className="space-y-3 rounded-2xl bg-secondary/60 p-4 @3xl:col-span-2"><h3 className="font-medium text-gray-900">{ui("onboarding.createTheAppRegistrationManually")}</h3><p>{ui("onboarding.createASingleTenantPublic")}</p><PermissionList choice={choice} /><Button variant="outline" onClick={() => void bridge.app.openExternal(MANUAL_APP_REGISTRATION_URL)}>{ui("onboarding.openTheManualGuide")}</Button></section>}
          {copied && <details className="rounded-2xl bg-secondary/60 p-4 @3xl:col-span-2" open><summary className="font-medium">{ui("onboarding.instructionsForYourAdministrator")}</summary><pre className="mt-3 whitespace-pre-wrap break-words text-xs">{setupHandoffText(choice)}</pre></details>}
          {script && (
            <div className="space-y-4 @3xl:col-span-2">
              <SetupScriptCard choice={choice} />
              <div className="flex justify-end">
                <Button type="button" variant="outline" onClick={onManual}>{ui("onboarding.nextSignIn")}</Button>
              </div>
            </div>
          )}
        </details>
        <details className="space-y-3">
          <summary className={`cursor-pointer ${onboardingLink}`}>
            {ui("onboarding.whatTheSetupDoes")}
          </summary>
          <div className="mt-3 space-y-4 rounded-2xl bg-secondary/60 p-4 text-left">
            <ul className="space-y-2 rounded-2xl border border-border bg-muted/40 p-4">
              {REASONS.map(({ icon: Icon, title, text }, index) => (
                <li key={index} className="flex gap-3">
                  <span className="flex size-8 flex-shrink-0 items-center justify-center rounded-full bg-card text-gray-900" aria-hidden="true"><Icon className="h-4 w-4" /></span>
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium text-gray-900">{ui(title)}</p>
                    <p className="text-gray-600">{ui(text)}</p>
                  </div>
                </li>
              ))}
            </ul>
            <p>{ui("onboarding.signInAsARoles", { roles: consentRoles() })}</p>
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>{ui("onboarding.yourBrowserOpensAndYou")}</li>
              <li>{ui("onboarding.tenuvaultCreatesTheAppRegistration")}</li>
              <li>{ui("onboarding.itGrantsTheAppRegistration")}</li>
              <li>{ui("onboarding.whenMicrosoftAcceptsSignIns")}</li>
            </ol>
            <p>
              {ui("onboarding.theSignInFromStep")}
            </p>
            <div className="rounded-2xl bg-gray-50"><PermissionList choice={choice} /></div>
            <Button type="button" variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(APP_REGISTRATION_GUIDE_URL)}>
              {ui("common.setupGuide")}
            </Button>
          </div>
        </details>
      </>}
    </div>
  )
}
