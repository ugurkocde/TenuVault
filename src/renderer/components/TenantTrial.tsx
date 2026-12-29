import { UiText, uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { isCommunitySchedule } from "../../shared/schedule-slots"
import { ORGANIZATION_LICENSE_GUIDANCE, ORGANIZATION_LICENSE_SETUP_GUIDANCE } from "../../shared/constants"
import { trialName, installationLimit, organizationLicenseRefusal } from "../../shared/trial-notices"
import { useEffect, useId, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { CalendarClock, GitCompareArrows, History, Hourglass, Info, Mail, ShieldCheck, Sparkles, X } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Input } from "~/components/ui/input"
import { useTenantOperations, useTenants } from "~/contexts/TenantContext"
import type { TenantLicenseStatus } from "../../shared/ipc"
import { allowsCisRemediation, allowsSecondaryCopies } from "../../shared/plans"
import { bridge } from "../lib/bridge"
import { formatDateTime, tenantPlan, useLicense } from "../lib/license"
import { openCheckout } from "../lib/purchase"
import { useTrialAction } from "../lib/trial-action"
import { SUPPORT_EMAIL, TRIAL_USED_MESSAGE, LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { changeTenantStorage, localSwitchConfirmation } from "../lib/storage"
import { useConfirm } from "~/components/ConfirmDialog"
import { CommunityTenantChoiceButton } from "./CommunityTenantPicker"

export function TrialHealthNotice() {
  const ui = useUiText()
  const { busy, error, run } = useTrialAction()
  return <span role="status" className="inline-flex flex-wrap items-center justify-center gap-2 text-sm text-amber-800">
    {error ? uiKnown(error) : ui("plans.couldNotCheckTrialAvailability")}
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(() => bridge.license.retryTrialHealth())}>
      {busy ? ui("common.checking2") : ui("common.retry")}
    </Button>
  </span>
}

type LicenseStatusValue = ReturnType<typeof useLicense>["status"]

/** What happens when a running trial ends, for the card and the setup row. */
export function trialEndText(status: LicenseStatusValue, tenant: TenantLicenseStatus): string {
  // Community Free covers one tenant. Once another tenant holds it, the end of this trial
  // opens no choice: this tenant then needs a license.
  if (status?.communityTenantId && status.communityTenantId !== tenant.tenantId)
    return uiText("plans.whenTheTrialEndsThisTenant")
  return uiText("plans.whenTheTrialEndsYou", { count: status?.tenants.filter(t => t.source === "trial" || t.trialEndsAt || t.plan === "community").length ?? 0 })
}

export function TrialUsage({ tenant }: { tenant: TenantLicenseStatus }) {
  const [summary, setSummary] = useState<string | null>(null)
  useEffect(() => {
    let current = true
    setSummary(null)
    void Promise.resolve().then(() => bridge.license.trialUsage(tenant.tenantId)).then(value => { if (current) setSummary(value) }).catch(() => {})
    return () => { current = false }
  }, [tenant.tenantId, tenant.trialEndsAt, tenant.trialUsageRevision])
  return summary ? <p className="text-sm">{uiKnown(summary)}</p> : null
}

export function TrialKeyRefusalActions({ message, tenant, source }: { message: string; tenant?: TenantLicenseStatus; source: string }) {
  return message.includes(TRIAL_USED_MESSAGE) ? <TrialActions tenant={tenant} source={source} /> : null
}

/** Only announce an extension once main confirms a later signed end for this tenant. */
async function extendTrial(tenant: TenantLicenseStatus): Promise<string> {
  const updated = await bridge.license.tenantTrialAction(tenant.tenantId, "extend_trial")
  const current = updated?.tenants.find(t => t.tenantId === tenant.tenantId)
  const end = current?.trialEndsAt
  if (!current?.entitled || current.source !== "trial" || !end ||
      !(Date.parse(end) > Math.max(Date.now(), Date.parse(tenant.trialEndsAt ?? "") || 0))) {
    throw new Error(uiText("plans.extensionNotConfirmed"))
  }
  return uiText("plans.trialExtendedEndsOnEnd", { end: formatDateTime(end) })
}

/** Reflect the tenant's signed remediation claim, including existing Pro grants. */
export function TenantPlanFeatures({ tenant }: { tenant: TenantLicenseStatus }) {
  const ui = useUiText()
  const plan = tenantPlan(tenant)
  if (!allowsSecondaryCopies(plan)) return null
  return <p className="text-sm text-gray-600">{allowsCisRemediation(plan, tenant.cisRemediation)
    ? ui("plans.cisAndCopiesWithRemediation") : ui("plans.cisAndCopiesAssessOnly")}</p>
}

export function TrialActions({ tenant, source }: { tenant?: TenantLicenseStatus; source: string }) {
  const ui = useUiText()
  const { status } = useLicense()
  const { busy, error, run } = useTrialAction()
  const [notice, setNotice] = useState("")
  const [action, setAction] = useState<"buy" | "extend" | null>(null)
  const [extended, setExtended] = useState(false)
  const [supportError, setSupportError] = useState("")
  const days = status?.tenantTrialPolicy?.extensionDays
  const msp = (tenant?.trialPlan ?? tenant?.plan ?? status?.trialEndedPlan) === "msp"
  // i18n-ignore: subject of the email our support team receives
  const mailto = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("TenuVault Enterprise: quote or invoice")}`
  return <div className="min-w-0 space-y-2 text-sm font-normal">
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" disabled={busy} onClick={() => { setAction("buy"); void run(() => openCheckout(source)).finally(() => setAction(null)) }}>{ui("common.buyPro")}</Button>
      {msp && <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => openCheckout(source, { plan: "msp" }))}>{ui("plans.buyMsp")}</Button>}
      {tenant?.trialCanExtend && !extended && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setAction("extend"); void run(async () => {
        setNotice(await extendTrial(tenant))
        setExtended(true)
      }).finally(() => setAction(null)) }}>{busy && action === "extend" ? ui("plans.extendingTrial") : days ? ui("plans.extendTrialByDaysDays", { days }) : ui("plans.extendYourTrial")}</Button>}
      {tenant?.trialExtensionAvailableAt && Date.parse(tenant.trialExtensionAvailableAt) > Date.now() && !extended && <p className="text-gray-600">{ui("plans.youCanExtendOnceFrom", { trialExtensionAvailableAt: formatDateTime(tenant.trialExtensionAvailableAt) })}</p>}
      {tenant && !tenant.trialCanExtend && !tenant.trialExtensionAvailableAt && !tenant.trialExtensionUnavailable && tenant.source === "trial" && !extended && <p className="text-gray-600">{ui("plans.checkTheLicensePageFor")}</p>}
    </div>
    <p className="text-gray-600"><UiText id="plans.questionsOrNeedAQuote" values={{ email: SUPPORT_EMAIL }} components={{ a: <a className="font-medium text-blue-700 underline underline-offset-2" href={mailto} onClick={event => {
      event.preventDefault()
      setSupportError("")
      void bridge.app.openExternal(mailto).catch((error: unknown) => setSupportError(error instanceof Error ? error.message : String(error)))
    }} /> }} /></p>
    {supportError && <p role="alert">{uiKnown(supportError)}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{uiKnown(error)}</p>}
  </div>
}

/** Switches back to a trial this installation ended early. Offered until the trial's original end; resuming adds no time. */
export function TrialResume({ tenant, compact = false, variant, size, onResumed, action }: {
  tenant: TenantLicenseStatus; compact?: boolean; variant?: "default" | "outline"; size?: "default" | "sm"; onResumed?: () => void
  /** The caller's action state. A caller that outlives this offer passes it and shows the error itself: a refusal removes the offer. */
  action?: ReturnType<typeof useTrialAction>
}) {
  const ui = useUiText()
  const own = useTrialAction()
  const { busy, run } = action ?? own
  const error = action ? "" : own.error
  if (!tenant.trialCanResume || !tenant.trialResumeUntil) return null
  const days = Math.max(1, Math.ceil((Date.parse(tenant.trialResumeUntil) - Date.now()) / 86400_000))
  const Container = compact ? "span" : "div"
  const Text = compact ? "span" : "p"
  return <Container className={compact ? "inline-flex flex-wrap items-center gap-3" : "flex flex-wrap items-center gap-3"}>
    <Button type="button" variant={variant} size={size} disabled={busy} onClick={() => void run(async () => {
      await bridge.license.tenantTrialAction(tenant.tenantId, "resume_trial")
      await onResumed?.()
    })}>{busy ? ui("plans.resumingTrial") : ui("plans.resumeTrialPlan", { trialPlan: uiKnown(trialName(tenant.trialPlan ?? tenant.plan)) })}</Button>
    <Text className="text-sm text-gray-600">{compact
      ? ui("plans.countDaysLeftUntilTrial", { count: days, trialResumeUntil: formatDateTime(tenant.trialResumeUntil) })
      : ui("plans.youEndedTheTrialPlan", { trialPlan: uiKnown(trialName(tenant.trialPlan ?? tenant.plan)), trialResumeUntil: formatDateTime(tenant.trialResumeUntil), count: days })}</Text>
    {error && <Text role="alert">{uiKnown(error)}</Text>}
  </Container>
}

/**
 * The tenant trial per signed-in tenant without a license. `setupTenantId` is the tenant the setup
 * wizard is connecting, which is not saved yet. `guidanceInRows` is for a page whose tenant rows
 * already explain a license that was shared through another app registration.
 */
export function TenantTrialOptions({ onStarted, tenantId, setupTenantId, guidanceInRows = false, compact = false, variant, size }: { onStarted?: () => void; tenantId?: string; setupTenantId?: string; guidanceInRows?: boolean; compact?: boolean; variant?: "default" | "outline"; size?: "default" | "sm" } = {}) {
  const ui = useUiText()
  const { status } = useLicense()
  const { busy, error, run } = useTrialAction()
  // Kept here and not in the offer: a resume the service refuses for good removes the offer,
  // and the reason has to stay on screen.
  const resume = useTrialAction()
  if (!status || status.hasKey) return null
  const Container = compact ? "span" : "div"
  const Text = compact ? "span" : "p"
  return <Container className={compact ? "inline-flex flex-wrap items-center gap-3" : "space-y-3"}>
    {status.trialHealthUnavailable && !compact && !status.tenants.some(t => t.activated) && <TrialHealthNotice />}
    {status.tenants.filter(t => t.signedIn && !t.entitled && t.message !== TRIAL_USED_MESSAGE
      // A caller that asks for one tenant, a plan prompt, gets that tenant only.
      && (!tenantId || t.tenantId === tenantId)
      // A resume is offered whether or not the trial switch is known.
      && (t.trialCanResume || status.tenantTrialsEnabled || t.trialRefusal || installationLimit(t))).map(tenant => {
      const organization = organizationLicenseRefusal(tenant)
      const notice = installationLimit(tenant) ? tenant.message : organization
        ? (tenant.tenantId === setupTenantId ? ORGANIZATION_LICENSE_SETUP_GUIDANCE : ORGANIZATION_LICENSE_GUIDANCE)
        : tenant.trialRefusal
      return <Container key={tenant.tenantId} className={compact ? "inline-flex flex-wrap items-center gap-3" : "flex flex-wrap items-center gap-3"}>
        {tenant.trialCanResume ? <TrialResume tenant={tenant} compact={compact} variant={variant} size={size} onResumed={onStarted} action={resume} /> : <>
          {(!compact || organization) && notice && notice !== error && !(guidanceInRows && (organization || notice === tenant.message)) && <Text role="status" className={organization ? "text-sm text-gray-700" : undefined}>{uiKnown(notice)}</Text>}
          {tenant.activated ? <Text className="text-sm text-gray-600">{ui("plans.checkTheSavedActivationBefore")}</Text> : status.tenantTrialsEnabled && !organization && !(tenant.trialRefusalPermanent ?? Boolean(tenant.trialRefusal)) && <><Button variant={variant} size={size} disabled={busy} onClick={() => void run(async () => {
            await bridge.license.startTenantTrial(tenant.tenantId)
            await onStarted?.()
          })}>{ui("plans.tryProFree")}</Button><Text className="text-sm text-gray-600">{ui("plans.noCardNoEmailStarts")}</Text></>}
        </>}
      </Container>
    })}
    {error && <Text role="alert">{uiKnown(error)}</Text>}
    {resume.error && <Text role="alert">{uiKnown(resume.error)}</Text>}
  </Container>
}

export function TrialContact({ tenant, allowUnknownRemoval = false, stacked = false }: { tenant: TenantLicenseStatus; allowUnknownRemoval?: boolean; /** For a narrow column: the button goes under the field. */ stacked?: boolean }) {
  const ui = useUiText()
  const { busy, error, run } = useTrialAction()
  const [email, setEmail] = useState(tenant.trialEmail ?? "")
  const [saved, setSaved] = useState(Boolean(tenant.trialEmail))
  useEffect(() => setSaved(Boolean(tenant.trialEmail)), [tenant.trialEmail])
  const [message, setMessage] = useState("")
  const save = (address?: string) => run(async () => {
    setMessage("")
    await bridge.license.tenantTrialAction(tenant.tenantId, "trial_contact", address)
    setSaved(Boolean(address))
    setMessage(address ? ui("plans.emailAddressSaved") : ui("plans.emailAddressRemoved"))
  })
  return <div className="space-y-3 rounded-2xl bg-gray-50 p-4">
    <div className={stacked ? "flex flex-col items-start gap-2" : "flex flex-col items-stretch gap-2 xl:flex-row xl:items-end"}>
      <label className="flex w-full min-w-0 flex-1 flex-col gap-1.5 text-sm font-medium">{ui("plans.optionalEmail")}
        <Input type="email" className="font-normal" value={email} maxLength={254} onChange={event => setEmail(event.target.value)} />
      </label>
      <Button variant="outline" className="h-auto min-h-10 max-w-full whitespace-normal text-left" disabled={busy || !email.trim()} onClick={() => void save(email.trim())}><Mail />{tenant.plan === "msp" ? ui("plans.emailMeSetupTipsTrial") : ui("plans.emailMeSetupTipsTrialReminders")}</Button>
    </div>
    {(saved || allowUnknownRemoval) && <Button variant="ghost" size="sm" className="h-auto px-0 text-gray-600 underline-offset-4 hover:bg-transparent hover:underline dark:hover:bg-transparent" disabled={busy} onClick={() => void save()}>{ui("plans.removeTheSavedEmailAddress")}</Button>}
    <p className="text-xs text-gray-500">{tenant.plan === "msp"
      ? ui("plans.upTo5EmailsFromNow")
      : ui("plans.upTo5EmailsFrom")} <a className="underline underline-offset-2" href="https://www.tenuvault.com/privacy" target="_blank" rel="noreferrer">{ui("plans.privacyPolicy")}</a></p>
    {(message || tenant.trialEmail) && <p role="status">{message || ui("plans.emailAddressSaved")}</p>}
    {error && <p role="alert">{uiKnown(error)}</p>}
  </div>
}

export function TenantTrialLine({ tenant }: { tenant: TenantLicenseStatus }) {
  const ui = useUiText()
  const { status } = useLicense()
  const { busy, error, run } = useTrialAction()
  const [panel, setPanel] = useState<"features" | "email" | null>(null)
  const panelId = useId()
  const days = Math.max(0, Math.ceil((Date.parse(tenant.trialEndsAt ?? "") - Date.now()) / 86400_000))
  const toggle = (next: "features" | "email") => setPanel(current => current === next ? null : next)
  const quiet = "text-gray-700 underline decoration-gray-400 underline-offset-4 hover:text-gray-900"
  return <section aria-label={uiKnown(trialName(tenant.plan, true))} className="rounded-2xl border border-gray-200 bg-white">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-1 text-sm">
      <p className="font-medium text-gray-900" title={ui("plans.endsOnTrialEndsAt", { trialEndsAt: formatDateTime(tenant.trialEndsAt!) })}>{ui("plans.planCountDaysLeft", { count: days, plan: uiKnown(trialName(tenant.plan, true)) })}</p>
      <button type="button" className={quiet} aria-expanded={panel === "features"} aria-controls={panelId} onClick={() => toggle("features")}>{ui("common.whatsIncluded")}</button>
      <button type="button" className={quiet} aria-expanded={panel === "email"} aria-controls={panelId} onClick={() => toggle("email")}>{ui("plans.getTrialReminders")}</button>
      <Button type="button" variant="ghost" size="icon" className="ml-auto size-8 rounded-full" disabled={busy} onClick={() => void run(() => bridge.license.tenantTrialAction(tenant.tenantId, "acknowledge"))}><X aria-hidden="true" /><span className="sr-only">{ui("plans.dismissPlanMessage", { plan: uiKnown(trialName(tenant.plan)) })}</span></Button>
    </div>
    <div id={panelId} hidden={!panel} className="border-t border-gray-100 px-4 py-3">
      {panel === "features" && <>
        <ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <li><Link className={quiet} to="/portal/backup?tab=schedule">{ui("plans.dailyBackupSchedule")}</Link></li>
          <li><Link className={quiet} to="/portal/backup?tab=restore">{ui("plans.fullRestore")}</Link></li>
          <li><Link className={quiet} to="/portal/drift">{ui("plans.driftRevert")}</Link></li>
          <li><Link className={quiet} to="/portal/frameworks/cis-benchmarks">{ui("common.cisBenchmarks")}</Link></li>
          {tenant.plan === "msp" && <li>{ui("plans.mspFeaturesIncludingBulkActions")}</li>}
        </ul>
        <TenantPlanFeatures tenant={tenant} />
        <p className="mt-3 text-sm text-gray-600">{ui("plans.nothingIsChargedAndNo", { status: trialEndText(status, tenant) })}</p>
      </>}
      {panel === "email" && <TrialContact tenant={tenant} />}
    </div>
    {error && <p role="alert" className="px-4 pb-3 text-sm">{uiKnown(error)}</p>}
  </section>
}

export function TenantTrialCard({ tenant, allowUnknownContactRemoval = false, children }: { tenant: TenantLicenseStatus; allowUnknownContactRemoval?: boolean; children?: ReactNode }) {
  const ui = useUiText()
  const { status } = useLicense()
  const { busy, error, run: perform } = useTrialAction()
  const name = useTenants().find(t => t.credentials?.tenantId?.toLowerCase() === tenant.tenantId)?.name
  const [notice, setNotice] = useState("")
  const extend = () => perform(async () => {
    setNotice(await extendTrial(tenant))
  })
  // Ending moves the tenant to Community at once, so the admin confirms it first. Until the
  // trial's own end this installation can switch back on the License page.
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [endError, setEndError] = useState("")
  const endTrial = () => perform(async () => {
    setEndError("")
    try {
      await bridge.license.tenantTrialAction(tenant.tenantId, "end_trial")
      setConfirmEnd(false)
    } catch (error) {
      setEndError(error instanceof Error ? error.message : String(error))
    }
  })
  const days = tenant.trial ? Math.max(0, Math.ceil((Date.parse(tenant.trialEndsAt ?? "") - Date.now()) / 86400_000)) : 0
  const canEnd = tenant.trial && tenant.canEnd
  const footer = canEnd || (!status?.tenantTrialsEnabled && tenant.trialCanExtend)
  return <section className="overflow-hidden rounded-3xl border border-gray-200 bg-white">
    <header className="tv-trial-header flex flex-wrap items-center justify-between gap-4 px-6 py-5">
      <div className="flex min-w-0 items-center gap-4">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl border border-blue-100 bg-white text-blue-700">{days > 0 ? <Sparkles className="size-5" /> : <Hourglass className="size-5" />}</span>
        <div className="min-w-0">
          <h2 className="text-xl font-medium">{tenant.trial ? uiKnown(trialName(tenant.trialPlan ?? tenant.plan, true)) : ui("plans.planEnded", { plan: uiKnown(trialName(tenant.trialPlan ?? tenant.plan, true)) })}{name && <span className="ml-2 text-sm font-normal text-gray-600">{name}</span>}</h2>
          {tenant.trialEndsAt && (tenant.trial || Date.parse(tenant.trialEndsAt) <= Date.now()) && <p className="text-sm text-gray-600">{days > 0 ? ui("plans.endsOnDate", { date: formatDateTime(tenant.trialEndsAt) }) : ui("plans.endedOnDate", { date: formatDateTime(tenant.trialEndsAt) })}</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {days > 0 && <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-100 bg-white px-3 py-1 text-sm font-medium text-blue-700"><CalendarClock className="size-4" /><span><UiText id="plans.countDaysLeft" values={{ count: days }} components={{ span: <span className="tabular-nums" /> }} /></span></span>}
      </div>
    </header>
    <div className="space-y-5 px-6 py-5">
      {status?.tenantTrialsEnabled && <TrialUsage tenant={tenant} />}
      {!tenant.trial && <p className="text-sm text-gray-600">{ui("plans.oneTenantContinuesOnCommunity", { count: status?.tenants.filter(t => !t.entitled && t.trialEndsAt).length ?? 0 })}</p>}
      {tenant.trial && <p className="flex gap-2 text-sm text-gray-600"><Info className="mt-0.5 size-4 shrink-0 text-gray-500" /><span>{ui("plans.nothingIsChargedAndNo", { status: trialEndText(status, tenant) })}</span></p>}
      {tenant.trial && tenant.plan === "msp" && <p className="text-sm">{ui("plans.yourTrialIncludesAllPro")}</p>}
      {tenant.trial && <TenantPlanFeatures tenant={tenant} />}
      {tenant.trial && <TrialContact tenant={tenant} allowUnknownRemoval={allowUnknownContactRemoval} />}
      {status?.tenantTrialsEnabled && <TrialActions tenant={tenant} source={tenant.trial ? "license-page-trial" : "trial-end"} />}
      {children}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {error && <p role="alert" className="text-sm">{uiKnown(error)}</p>}
    </div>
    {footer && <footer className="flex flex-wrap items-center gap-2 border-t border-gray-100 px-6 py-4">
      {canEnd && <Button variant="ghost" disabled={busy} onClick={() => { setEndError(""); setConfirmEnd(true) }}>{ui("plans.useCommunityInstead")}</Button>}
      {!status?.tenantTrialsEnabled && tenant.trialCanExtend && <Button variant="outline" disabled={busy} onClick={() => void extend()}>{ui("plans.needMoreTimeExtendYour")}</Button>}
    </footer>}
    <Dialog open={confirmEnd} onOpenChange={open => { if (!open && !busy) setConfirmEnd(false) }}>
      <DialogContent hideClose={busy}>
        <DialogHeader>
          <DialogTitle>{ui("plans.endThePlanNow", { plan: uiKnown(trialName(tenant.plan)) })}</DialogTitle>
          <DialogDescription>{ui("plans.thisTenantMovesToCommunity")}{" "}{tenant.trialEndsAt ? ui("plans.youCanSwitchBackTo", { plan: uiKnown(trialName(tenant.plan)), trialEndsAt: formatDateTime(tenant.trialEndsAt) }) : ui("plans.theTrialCannotBeStarted")}{" "}{ui("plans.backupsAndSettingsAreKept")}</DialogDescription>
        </DialogHeader>
        {(endError || error) && <p role="alert" className="text-sm text-red-700">{endError ? ui("plans.errorTheTrialIsStill", { error: uiKnown(endError) }) : uiKnown(error)}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmEnd(false)}>{ui("plans.keepTheTrial")}</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void endTrial()}>{busy ? ui("plans.endingTrial") : ui("plans.endTrialAndUseCommunity")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </section>
}

/**
 * The trial in the setup's Storage step: one compact row with the optional email.
 */
export function TrialStartedRow({ tenant }: { tenant: TenantLicenseStatus }) {
  const ui = useUiText()
  const { status } = useLicense()
  const days = Math.max(1, Math.ceil((Date.parse(tenant.trialEndsAt ?? "") - Date.now()) / 86400_000))
  return <section aria-label={uiKnown(trialName(tenant.plan, true))} className="space-y-3 rounded-3xl border border-gray-200 p-5">
    <p className="flex items-start gap-3 text-sm text-gray-700">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-blue-50 text-blue-700" aria-hidden="true"><Sparkles className="size-4" /></span>
      <span>
        <span className="block font-medium text-gray-900">{ui("plans.planStartedCountDaysUntil", { count: days, plan: uiKnown(trialName(tenant.plan, true)), trialEndsAt: formatDateTime(tenant.trialEndsAt!) })}</span>
        {ui("plans.nothingIsChargedAndNo", { status: trialEndText(status, tenant) })}
      </span>
    </p>
    <TrialContact tenant={tenant} stacked />
  </section>
}

/** What the trial adds, offered once the first backup is done. */
export function TrialShortcuts({ tenantId }: { tenantId: string }) {
  const ui = useUiText()
  const { status } = useLicense()
  const tenant = status?.tenants.find(t => t.tenantId === tenantId.toLowerCase())
  if (!tenant?.trial || tenant.source !== "trial") return null
  const shortcut = "inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 [&_svg]:size-4 [&_svg]:text-blue-700"
  return <div className="space-y-2">
    <p className="text-sm font-medium text-gray-900">{ui("plans.alsoInYourPlan", { plan: uiKnown(trialName(tenant.plan)) })}</p>
    <div className="flex flex-wrap gap-2">
      <Link className={shortcut} to="/portal/backup?tab=restore"><History />{ui("plans.fullRestore")}</Link>
      <Link className={shortcut} to="/portal/drift"><GitCompareArrows />{ui("plans.driftRevert")}</Link>
      <Link className={shortcut} to="/portal/frameworks/cis-benchmarks"><ShieldCheck />{ui("common.cisBenchmarks")}</Link>
    </div>
  </div>
}

function TrialAzureChoice() {
  const ui = useUiText()
  const tenants = useTenants()
  const { updateTenant } = useTenantOperations()
  const { confirm, confirmDialog } = useConfirm()
  const { busy, error, run } = useTrialAction()
  const { status } = useLicense()
  return <>{confirmDialog}{tenants.filter(t => t.credentials && t.resources?.storageAccountName && !t.resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && status?.tenants.some(licensed => licensed.trialEndsAt && !licensed.entitled && licensed.tenantId === t.credentials?.tenantId?.toLowerCase())).map(t => <Button key={t.credentials!.tenantId} variant="outline" disabled={busy} onClick={() => void run(async () => {
    if (await confirm(localSwitchConfirmation())) await updateTenant(t.id, changeTenantStorage(t, { kind: "local" }))
  })}>{ui("plans.switchTenantNameToWeekly", { tenantName: t.name })}</Button>)}{error && <p role="alert" className="basis-full text-sm">{uiKnown(error)}</p>}</>
}

export function TrialChanges({ tenantId }: { tenantId?: string }) {
  const ui = useUiText()
  const { status } = useLicense()
  const tenants = useTenants()
  const [flexibleSchedule, setFlexibleSchedule] = useState(false)
  const [workflows, setWorkflows] = useState(false)
  const [longHistory, setLongHistory] = useState(false)
  const trialIds = (status?.tenants.filter(t => t.trialEndsAt && (!tenantId || t.tenantId === tenantId)).map(t => t.tenantId) ?? []).sort().join(",")
  useEffect(() => {
    let active = true
    const ids = trialIds ? trialIds.split(",") : []
    setWorkflows(false)
    void Promise.resolve().then(() => Promise.all(ids.map(id => bridge.license.trialWorkflowsConfigured(id)))).then(values => { if (active) setWorkflows(values.some(Boolean)) }).catch(() => { if (active) setWorkflows(false) })
    return () => { active = false }
  }, [trialIds])
  useEffect(() => {
    void bridge.schedules.list().then(schedules => setFlexibleSchedule(schedules.some(s => s.enabled && !isCommunitySchedule(s) && status?.tenants.some(t => t.trialEndsAt && (!status?.tenantTrialsEnabled || !tenantId || t.tenantId === tenantId) && t.tenantId === s.tenantId)))).catch(() => {})
    void bridge.preferences.get().then(prefs => setLongHistory(prefs.retentionDays === 0 || prefs.retentionDays > 30)).catch(() => {})
  }, [status, tenantId])
  const azure = tenants.some(t => t.resources?.storageAccountName && !t.resources.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && status?.tenants.some(licensed => licensed.trialEndsAt && (!status?.tenantTrialsEnabled || !tenantId || licensed.tenantId === tenantId) && licensed.tenantId === t.credentials?.tenantId?.toLowerCase()))
  return <ul className="list-disc space-y-1 pl-5 text-sm">
    {flexibleSchedule && <li>{ui("plans.yourSavedScheduleRunsWeekly")}</li>}
    {azure && <li><UiText id="plans.azureStorageBackupsPauseSwitch" components={{ a: <Link to="/portal/backup?tab=schedule" /> }} /></li>}
    {workflows && <li>{ui("plans.alertsHealthReviewAndChange")}</li>}
    {longHistory && <li>{ui("plans.backupHistoryReturnsTo30")}</li>}
    {(status?.tenants.filter(t => t.trialEndsAt).length ?? 0) > 1 && <li>{ui("plans.youChooseWhichTenantContinues")}</li>}
  </ul>
}

export function trialEndVisible(status: ReturnType<typeof useLicense>["status"]) {
  return Boolean(status?.tenants.some(t => t.trialEndsAt && !t.entitled && Date.parse(t.trialEndsAt) <= Date.now() && !t.trialAcknowledged))
}

export function TenantTrialNotices({ showWelcome = true }: { showWelcome?: boolean }) {
  const ui = useUiText()
  const { status } = useLicense()
  const { busy, error, run } = useTrialAction()
  if (!status) return null
  const welcome = showWelcome && status.tenants.find(t => t.entitled && t.source === "trial" && !t.trialAcknowledged)
  const ended = status.tenants.find(t => t.trialEndsAt && !t.entitled && Date.parse(t.trialEndsAt) <= Date.now() && !t.trialAcknowledged)
  if (!welcome && !ended) return null
  return <div className="space-y-3 px-6 pt-5 lg:px-8">
    {welcome && <TenantTrialLine key={`started-${welcome.tenantId}`} tenant={welcome} />}
    {ended && <TenantTrialCard key={`ended-${ended.tenantId}`} tenant={ended}>
      <TrialChanges tenantId={ended.tenantId} />
      <div className="flex flex-wrap items-center gap-2">
        {!status.tenantTrialsEnabled && <Button className="bg-coral-500 text-white hover:bg-coral-600" disabled={busy} onClick={() => void run(() => openCheckout("trial-end"))}>{ui("common.buyPro")}</Button>}
        <Button variant="outline" disabled={busy} onClick={() => void run(() => bridge.license.tenantTrialAction(ended.tenantId, "acknowledge"))}>{ui("plans.continueOnCommunity")}</Button>
        <CommunityTenantChoiceButton />
        <TrialAzureChoice />
      </div>
      {error && <p role="alert">{uiKnown(error)}</p>}
    </TenantTrialCard>}
  </div>
}
