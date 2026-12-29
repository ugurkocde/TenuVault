import { UiText, uiKnown, uiLanguage, useUiText } from "@desktop/lib/i18n"
import { onboardingLink, onboardingPrimary } from "./OnboardingCard"
import { BrowserSignInWait } from "./OnboardingConnection"
import { DEFAULT_SETUP_CHOICE, requestedPermissions, setupScriptArguments, type PermissionChoice } from "../../shared/services/manifest"
import { localizedScript } from "../../shared/localize"
import { trialKeyRefusalText } from "../../shared/trial-notices"
import { showCommunityLimitError } from "../lib/plan-dialog"
import { TrialKeyRefusalActions } from "./TenantTrial"
import { useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from "react"
import { AlertCircle, Check, ChevronDown, ClipboardPaste, Copy, Download, ExternalLink, KeyRound, Loader2, Send, ShieldCheck, X } from "lucide-react"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { Label } from "~/components/ui/label"
import setupScript from "../../../resources/New-TenuVaultDesktopApp.ps1?raw"
import type { SignedInAccount } from "../../shared/ipc"
import {
  APP_REGISTRATION_GUIDE_URL,
  MANUAL_APP_REGISTRATION_URL,
  parseSetupOutput,
  SETUP_SCRIPT_FILE_NAME,
  setupHandoffText,
} from "../../shared/app-registration"
import { bridge } from "../lib/bridge"
import { CONSENT_ROLES } from "../../shared/sign-in-words"
import { SetupCallLink } from "./SetupCallLink"
import { SetupDiagnosticsReminder } from "./SetupDiagnostics"
import { SignInErrorActions, SignInRecoveryPanel, useWaitedLong } from "./SignInRecovery"

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i
// i18n-ignore: compared with the message of the main process
const CANCELLED = "Sign-in cancelled."

/** The roles in a sentence: "A, B or C". */
export const consentRoles = () => new Intl.ListFormat(uiLanguage(), { type: "disjunction" }).format(CONSENT_ROLES)

/** A PowerShell single-quoted string. PowerShell also ends one at a typographic single quote, so each one inside is doubled too. */
const psQuote = (value: string) => `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, (quote) => quote + quote)}'`

/** The PowerShell command that runs the saved script: change to its folder when known, then run it. */
export function setupCommand(folder?: string, fileName = SETUP_SCRIPT_FILE_NAME): string {
  const run = /^[\w.-]+$/.test(fileName) ? `./${fileName}` : `& ${psQuote(`./${fileName}`)}`
  return folder ? `cd ${psQuote(folder)}\n${run}` : run
}

function useCopied(): [string | null, (id: string, text: string) => Promise<void>, string] {
  const [copied, setCopied] = useState<string | null>(null)
  const [error, setError] = useState("")
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async (id: string, text: string) => {
    setError("")
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(null), 2500)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }
  return [copied, copy, error]
}

function Step({ number, title, children }: { number: number; title: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="flex size-7 flex-shrink-0 items-center justify-center rounded-full bg-card text-sm font-semibold text-gray-900" aria-hidden="true">{number}</span>
      <div className="min-w-0 flex-1 space-y-2 pt-0.5">
        <p className="font-medium text-gray-900">{title}</p>
        {children}
      </div>
    </li>
  )
}

function CommandLine({ command, label, copied, onCopy }: { command: string; label: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="flex items-start gap-2 rounded-2xl bg-slate-900 py-2 pl-4 pr-2">
      <code className="min-w-0 flex-1 whitespace-pre-wrap break-all py-1 font-mono text-xs text-slate-100">{command}</code>
      <Button type="button" size="sm" variant="ghost" className="text-slate-100 hover:bg-slate-800 hover:text-white" onClick={onCopy} aria-label={label}>
        {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
      </Button>
    </div>
  )
}

/** The permissions the setup script grants, so the admin who consents sees them first. */
export function PermissionList({ choice = DEFAULT_SETUP_CHOICE }: { choice?: PermissionChoice }) {
  const ui = useUiText()
  return (
    <details className="group rounded-2xl bg-card px-4 py-3">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-gray-900">
        {ui("onboarding.permissionsTheAppRegistrationGets")}
        <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="mt-3 space-y-3 text-sm text-gray-700">
        <p>
          {ui("onboarding.theSetupGrantsTenantWide")}
        </p>
        <ul className="space-y-2">
          {requestedPermissions(choice, "delegated").map((entry) => (
            <li key={entry.api}>
              <span className="font-medium text-gray-900">{entry.api}:</span> <span className="font-mono text-xs">{entry.permissions.join(", ")}</span>
              <span className="block text-xs text-gray-600">{entry.api === "Microsoft Graph" ? ui("onboarding.accessForYourChosenServices") : ui("onboarding.usedOnlyForBackupsIn")}</span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-gray-600">
          <UiText id="onboarding.byDefaultAnyUserOf" components={{ code: <code className="font-mono" /> }} />
        </p>
      </div>
    </details>
  )
}

/**
 * Creating the app registration, step by step: save the script, run it, sign in, bring back the
 * two values it prints. Offers the handoff to another administrator and the manual route.
 */
export function SetupScriptCard({ choice = DEFAULT_SETUP_CHOICE }: { choice?: PermissionChoice }) {
  const ui = useUiText()
  const [saved, setSaved] = useState<{ folder?: string; fileName?: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const [copied, copy, copyError] = useCopied()

  const save = async () => {
    setSaving(true)
    setSaveError("")
    try {
      const result = await bridge.setup.saveScript()
      if (result.saved) setSaved({ folder: result.folder, fileName: result.fileName })
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const runCommand = setupCommand(saved?.folder, saved?.fileName) + setupScriptArguments(choice)

  return (
    <div className="space-y-4 rounded-3xl bg-blue-50/60 p-5 text-sm text-gray-700">
      <div className="flex items-start gap-3">
        <span className="flex size-9 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
          <ShieldCheck className="h-4 w-4" />
        </span>
        <div>
          <h2 className="text-base font-medium text-gray-900">{ui("onboarding.createTheAppRegistration")}</h2>
          <p className="text-gray-600">{ui("onboarding.oncePerTenantInA")}</p>
        </div>
      </div>
      <p>
        {ui("onboarding.tenuvaultSignsInThroughAn", { roles: consentRoles() })}
      </p>

      <ol className="space-y-4">
        <Step number={1} title={ui("onboarding.saveTheSetupScript")}>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="mr-2 h-4 w-4" aria-hidden="true" />}
              {ui("common.saveSetupScript")}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copy("script", localizedScript(setupScript))}>
              {copied === "script" ? <Check className="mr-2 h-4 w-4" aria-hidden="true" /> : <Copy className="mr-2 h-4 w-4" aria-hidden="true" />}
              {copied === "script" ? ui("common.copied") : ui("onboarding.copyScript")}
            </Button>
          </div>
          {saved?.folder && (
            <p role="status" className="text-xs text-gray-600">
              <UiText id="onboarding.savedToFolder" values={{ folder: saved.folder }} components={{ span: <span className="break-all font-mono text-gray-800" /> }} />
            </p>
          )}
          {copied === "script" && <p role="status" className="text-xs text-gray-600">{ui("onboarding.pasteItIntoAText", { fileName: SETUP_SCRIPT_FILE_NAME })}</p>}
          {saveError && <p role="alert" className="text-xs text-red-700">{uiKnown(saveError)}</p>}
        </Step>
        <Step number={2} title={ui("onboarding.runItInPowershell")}>
          <p className="text-gray-600">{ui("onboarding.openPowershellPowershell7Pwsh")}</p>
          <CommandLine command={runCommand} label={ui("onboarding.copyTheCommand")} copied={copied === "command"} onCopy={() => void copy("command", runCommand)} />
          <p className="text-xs text-gray-600">
            <UiText id="onboarding.ifPowershellRefusesToRun" components={{ code: <code className="whitespace-nowrap font-mono text-gray-800" /> }} />
          </p>
        </Step>
        <Step number={3} title={ui("onboarding.signInInYourBrowser")}>
          <p className="text-gray-600">
            {ui("onboarding.theScriptOpensYourBrowser")}
          </p>
        </Step>
        <Step number={4} title={ui("onboarding.returnToTenuvault")}>
          <p className="text-gray-600">
            {ui("onboarding.theScriptPrintsTheTenant")}
          </p>
        </Step>
      </ol>

      <PermissionList choice={choice} />

      <div className="flex flex-wrap gap-2 border-t border-blue-100 pt-4">
        <Button type="button" variant="outline" size="sm" onClick={() => void copy("handoff", setupHandoffText(choice))}>
          {copied === "handoff" ? <Check className="mr-2 h-4 w-4" aria-hidden="true" /> : <Send className="mr-2 h-4 w-4" aria-hidden="true" />}
          {copied === "handoff" ? ui("common.copied") : ui("onboarding.someoneElseIsTheAdmin")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(MANUAL_APP_REGISTRATION_URL)}>
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
          {ui("onboarding.createItByHandInstead")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(APP_REGISTRATION_GUIDE_URL)}>
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
          {ui("common.setupGuide")}
        </Button>
      </div>
      {copied === "handoff" && (
        <p role="status" className="text-xs text-gray-600">
          {ui("onboarding.sendTheInstructionsToYour")}
        </p>
      )}
      {copyError && <p role="alert" className="text-xs text-red-700">{ui("common.couldNotCopyError", { error: uiKnown(copyError) })}</p>}
    </div>
  )
}

export interface SignInFields {
  tenant: string
  clientId: string
  displayName: string
}

interface TenantSignInFormProps {
  expectedTenant?: string
  wizard?: boolean
  choice?: PermissionChoice
  onSignedIn: (account: SignedInAccount, displayName: string) => void
  /** Called with every change to the fields, so a caller can keep them. */
  onFieldsChange?: (fields: SignInFields) => void
  submitLabel?: string
  initial?: Partial<SignInFields>
  /**
   * Set right after the in-app setup made the app registration: the form signs in once by itself,
   * as this account, so the browser's session is used and the admin has nothing to enter.
   */
  autoSignIn?: { loginHint: string } | null
  /** Leaves out the box for pasted script output, when the IDs came from the in-app setup. */
  hidePaste?: boolean
}

/** Tenant, client id and optional display name, then interactive Microsoft sign-in. */
export function TenantSignInForm({ onSignedIn, onFieldsChange, submitLabel, initial, autoSignIn, hidePaste = false, choice, wizard, expectedTenant }: TenantSignInFormProps) {
  const ui = useUiText()
  const [initiallyFilled] = useState(Boolean(initial?.tenant && initial.clientId))
  const [tenant, setTenant] = useState(initial?.tenant ?? "")
  const [clientId, setClientId] = useState(initial?.clientId ?? "")
  const [displayName, setDisplayName] = useState(initial?.displayName ?? "")
  const [pasted, setPasted] = useState("")
  const [pasteNote, setPasteNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [automatic, setAutomatic] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  // Each sign-in counts as a new attempt, so the recovery panel waits its 3 minutes again.
  const [attempt, setAttempt] = useState(0)
  const [retrying, setRetrying] = useState(false)
  // Where the sign-in is after the browser step: Microsoft answered and the sign-in is completed,
  // then the license check. Only the browser step before them offers the recovery panel.
  const [afterBrowser, setAfterBrowser] = useState<"completing" | "license" | null>(null)
  const waitedLong = useWaitedLong(busy && !afterBrowser, attempt)
  const [errors, setErrors] = useState<{ tenant?: string; clientId?: string; form?: string; attempt?: boolean }>({})
  const notify = useRef(onFieldsChange)
  notify.current = onFieldsChange

  useEffect(() => { notify.current?.({ tenant, clientId, displayName }) }, [tenant, clientId, displayName])

  // Leaving the form cancels its browser wait and ignores a late answer. The cancel waits a tick,
  // so the remount of React's StrictMode check does not stop the automatic sign-in.
  const active = useRef(true)
  const signingIn = useRef(false)
  // Try again in the recovery panel: the cancelled sign-in starts once more when it has ended.
  const restart = useRef(false)
  useEffect(() => bridge.auth.onSignInPhase?.((phase) => { if (signingIn.current) setAfterBrowser(phase) }), [])
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      setTimeout(() => { if (!active.current && signingIn.current) void bridge.auth.cancelSignIn().catch(() => undefined) })
    }
  }, [])

  // The setup script leaves its two closing lines on the clipboard. While both ID fields are empty,
  // take them from there when the form opens and when the admin comes back to the window.
  const latestFields = useRef({ tenant, clientId, busy })
  latestFields.current = { tenant, clientId, busy }
  const filledFromClipboard = useRef("")
  useEffect(() => {
    let active = true
    const check = async () => {
      if (latestFields.current.tenant || latestFields.current.clientId || latestFields.current.busy) return
      try {
        const ids = await bridge.setup?.clipboardIds?.()
        const current = latestFields.current
        if (!active || !ids || current.tenant || current.clientId || current.busy) return
        // An admin who cleared the fields does not get the same pair back on the next focus.
        const pair = `${ids.tenantId} ${ids.clientId}`
        if (filledFromClipboard.current === pair) return
        filledFromClipboard.current = pair
        latestFields.current = { ...current, tenant: ids.tenantId, clientId: ids.clientId }
        setTenant(ids.tenantId)
        setClientId(ids.clientId)
        setPasteNote({ ok: true, text: ui("onboarding.filledInTheTenantId") })
      } catch { /* Older bridges and unavailable clipboards are harmless. */ }
    }
    void check()
    window.addEventListener("focus", check)
    return () => { active = false; window.removeEventListener("focus", check) }
  }, [])

  /** Fills the fields from pasted script output; returns whether anything was found. */
  const applyOutput = (text: string): boolean => {
    const found = parseSetupOutput(text)
    if (found.tenantId) setTenant(found.tenantId)
    if (found.clientId) setClientId(found.clientId)
    if (!found.tenantId && !found.clientId) return false
    setErrors({})
    setPasteNote({
      ok: true,
      text: found.tenantId && found.clientId
        ? ui("onboarding.filledInTheTenantIdAnd")
        : found.tenantId ? ui("onboarding.filledInTheTenantIdThe") : ui("onboarding.filledInTheClientId"),
    })
    return true
  }

  const onPasteOutput = (value: string) => {
    setPasted(value)
    if (!value.trim()) { setPasteNote(null); return }
    if (!applyOutput(value)) {
      setPasteNote({ ok: false, text: ui("onboarding.noIdsFoundPasteThe") })
    }
  }

  // Pasting the whole output into one of the ID fields fills both.
  const onFieldPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text")
    if (!/\n|id\s*:/i.test(text)) return
    if (applyOutput(text)) event.preventDefault()
  }

  const submit = async (loginHint?: string) => {
    // Enter can fire while a sign-in window is already open.
    if (signingIn.current) return
    const next: typeof errors = {}
    if (!GUID.test(tenant.trim()) && !DOMAIN.test(tenant.trim())) next.tenant = ui("onboarding.enterATenantIdOr")
    if (!GUID.test(clientId.trim())) next.clientId = ui("onboarding.theClientIdIsA")
    setErrors(next)
    if (next.tenant || next.clientId) { document.getElementById(next.tenant ? "tenant" : "clientId")?.focus(); return }

    signingIn.current = true
    setBusy(true)
    setAutomatic(Boolean(loginHint))
    setCancelling(false)
    setAfterBrowser(null)
    setAttempt((value) => value + 1)
    let again = false
    try {
      const options = { ...(loginHint ? { loginHint } : {}), ...(wizard ? { wizard, expectedTenant } : {}) }
      const account = await (loginHint || wizard ? bridge.auth.signIn(tenant.trim(), clientId.trim(), options) : bridge.auth.signIn(tenant.trim(), clientId.trim()))
      if (active.current) onSignedIn(account, displayName.trim())
    } catch (error) {
      if (!active.current) return
      const message = error instanceof Error ? error.message : ui("common.signInFailed")
      again = message === CANCELLED && restart.current
      // `attempt` marks the error a sign-in ended with, which offers the setup call. A cancel that
      // failed does not.
      if (message !== CANCELLED && !showCommunityLimitError(error)) setErrors({ form: message, attempt: true })
    } finally {
      signingIn.current = false
      restart.current = false
      if (active.current) {
        setBusy(false)
        setAutomatic(false)
        setCancelling(false)
        setRetrying(false)
        setAfterBrowser(null)
      }
    }
    // The main process keeps the setup's account hint for one sign-in only, so the new one asks
    // for the account.
    if (again && active.current) void submit()
  }

  // Straight after the in-app setup: sign in once, without asking for a click.
  const autoStarted = useRef(false)
  useEffect(() => {
    if (!autoSignIn || autoStarted.current) return
    autoStarted.current = true
    void submit(autoSignIn.loginHint)
    // Only the first render with the request counts; later field changes must not sign in again.
  }, [autoSignIn])

  const cancel = async () => {
    setCancelling(true)
    try {
      await bridge.auth.cancelSignIn()
    } catch (error) {
      if (!active.current) return
      setCancelling(false)
      setErrors({ form: error instanceof Error ? error.message : ui("onboarding.couldNotCancelTheSign") })
    }
  }

  // Cancels the browser wait and starts again. When the browser step has already ended, the main
  // process has nothing to cancel and says so: the sign-in goes on and nothing restarts.
  const tryAgain = async () => {
    restart.current = true
    setRetrying(true)
    try {
      if (await bridge.auth.cancelSignIn()) return
      restart.current = false
      if (active.current) setRetrying(false)
    } catch (error) {
      restart.current = false
      if (!active.current) return
      setRetrying(false)
      setErrors({ form: error instanceof Error ? error.message : ui("onboarding.couldNotCancelTheSign") })
    }
  }

  const field = (id: string, label: string, value: string, set: (v: string) => void, placeholder: string, error?: string, paste = false) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        name={id}
        placeholder={placeholder}
        value={value}
        onChange={(e) => set(e.target.value)}
        onPaste={paste ? onFieldPaste : undefined}
        spellCheck={false}
        autoComplete="off"
        disabled={busy}
        aria-invalid={Boolean(error)}
        aria-describedby={[wizard && id === "tenant" ? "tenant-id-help" : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined}
        className={error ? "border-red-400 focus-visible:ring-red-400" : undefined}
        onKeyDown={(e) => e.key === "Enter" && void submit()}
      />
      {wizard && id === "tenant" && <p id="tenant-id-help" className="text-xs text-gray-600">{ui("onboarding.findTenantIdOnThe")}</p>}
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-red-700">{uiKnown(error)}</p>}
    </div>
  )

  // What to do while the browser is open. The automatic sign-in after the in-app setup shows it
  // first, because there the admin did not press a button on this step.
  const waiting = wizard && !afterBrowser
  const status = busy && (waiting ? <div className="space-y-2">
    <BrowserSignInWait kind="signin" cancel={() => void cancel()} cancelling={cancelling} />
    {waitedLong && <SignInRecoveryPanel choice={choice} kind="signin" onTryAgain={() => void tryAgain()} retrying={retrying} />}
  </div> : (
    <div role="status" className="space-y-3 rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700">
      {afterBrowser === "completing"
        ? <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{ui("onboarding.completingSignIn")}</p>
        : automatic
        ? <>
            <p>{ui("onboarding.yourBrowserOpensOnceMore")}{!wizard && <>{" "}{ui("onboarding.tenuvaultThenChecksTheLicense")}</>}</p>
            <p className="text-xs text-gray-600">{ui("onboarding.ifMicrosoftSaysItCannot")}</p>
          </>
        : <p>{ui("onboarding.completeTheSignInIn")}{!wizard && <>{" "}{ui("onboarding.tenuvaultThenChecksTheLicense")}</>}</p>}
      <p className="text-xs text-gray-600">
        {ui("onboarding.ifMicrosoftReportsADevice")}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={() => void cancel()} disabled={cancelling}>
        <X className="mr-2 h-4 w-4" aria-hidden="true" />
        {cancelling ? ui("onboarding.cancelling") : ui("onboarding.cancelSignIn")}
      </Button>
      {waitedLong && <SignInRecoveryPanel choice={choice} kind="signin" onTryAgain={() => void tryAgain()} retrying={retrying} />}
    </div>
  ))

  const fields = <>
      {field("tenant", ui("onboarding.tenantIdOrDomain2"), tenant, setTenant, "contoso.onmicrosoft.com", errors.tenant, true)}
      {field("clientId", ui("onboarding.applicationClientId"), clientId, setClientId, "00000000-0000-0000-0000-000000000000", errors.clientId, true)}
      {field("displayName", ui("onboarding.displayNameOptional"), displayName, setDisplayName, ui("onboarding.contosoProduction"))}
  </>

  if (wizard && busy) return status

  const pasteMessage = <p id="setup-output-note" role="status" className={pasteNote && !pasteNote.ok ? "text-xs text-red-700" : "text-xs text-muted-foreground"}>
    {pasteNote?.text ?? ui("onboarding.orTypeTheValuesBelow")}
  </p>
  const pasteOutput = !hidePaste && (
    <div className="space-y-1.5 text-left">
      <Label htmlFor="setup-output" className={wizard ? "sr-only" : "flex items-center gap-2"}>
        <ClipboardPaste className="h-4 w-4" aria-hidden="true" /> {ui("onboarding.pasteTheScriptOutput")}
      </Label>
      <textarea
        id="setup-output"
        rows={4}
        value={pasted}
        onChange={(e) => onPasteOutput(e.target.value)}
        disabled={busy}
        spellCheck={false}
        placeholder={ui("onboarding.tenantId0000000000000000")}
        aria-describedby={!wizard || pasteNote ? "setup-output-note" : undefined}
        className="flex w-full rounded-2xl border border-input bg-background px-3 py-2 font-mono text-xs ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      />
      {!wizard && pasteMessage}
    </div>
  )

  return (
    <div className="space-y-4">
      {automatic && status}
      {!wizard && pasteOutput}
      {wizard && initiallyFilled
        ? <details open={Boolean(errors.tenant || errors.clientId) || undefined} className="space-y-3 text-sm">
            <summary className="cursor-pointer underline underline-offset-2">{ui("onboarding.connectionDetails")}</summary>
            {fields}
          </details>
        : fields}
      {errors.form && (
        <Alert variant="destructive" role="alert">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{uiKnown(trialKeyRefusalText(errors.form))}
            <TrialKeyRefusalActions message={errors.form} source="sign-in-trial-key-refused" />
            <SignInErrorActions choice={choice} message={errors.form} onTryAgain={() => void submit()} />
            {errors.attempt && <SetupCallLink source="signin-error" variant="hint" className="mt-3" />}
          </AlertDescription>
        </Alert>
      )}
      {!wizard && errors.form && <SetupDiagnosticsReminder step="signin" />}
      <Button onClick={() => void submit()} disabled={busy || !tenant || !clientId} className={wizard ? `mx-auto flex ${onboardingPrimary}` : "w-full bg-blue-600 hover:bg-blue-700"}>
        {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
        {busy ? ui("onboarding.waitingForSignIn") : submitLabel ?? ui("onboarding.signInWithMicrosoft")}
      </Button>
      {wizard && pasteOutput && <div className="space-y-2 text-center">
        <details className="space-y-3">
          <summary className={`cursor-pointer ${onboardingLink}`}>{ui("onboarding.pasteTheScriptOutput")}</summary>
          {pasteOutput}
        </details>
        {pasteNote && pasteMessage}
      </div>}
      {!automatic && status}
    </div>
  )
}
