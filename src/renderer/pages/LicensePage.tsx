import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { firstTenantPlan } from "../components/PlanChoice"
import { settingsHref } from "../lib/settings-section"
import { trialName, installationLimit, organizationLicenseRefusal, trialKeyRefusalText } from "../../shared/trial-notices"
import { TenantPlanFeatures, TenantTrialCard, TenantTrialOptions, TrialActions, TrialKeyRefusalActions, trialEndVisible } from "../components/TenantTrial"
import { CommunityTenantChoiceButton } from "../components/CommunityTenantPicker"
import { useEffect, useRef, useState, type MouseEvent } from "react"
import { Link } from "react-router-dom"
import {
  AlertCircle,
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  Sparkles,
  WifiOff,
} from "lucide-react"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { Badge } from "~/components/ui/badge"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { Checkbox } from "~/components/ui/checkbox"
import { Input } from "~/components/ui/input"
import { Label } from "~/components/ui/label"
import type { LicenseStatus, TenantLicenseStatus } from "../../shared/ipc"
import { INVOICE_REQUEST_EMAIL, INVOICE_REQUEST_URL, ORGANIZATION_LICENSE_GUIDANCE, TRIAL_USED_MESSAGE } from "../../shared/constants"
import { LicenseAgreementLink } from "../components/LicenseAgreementDialog"
import { openCheckout } from "../lib/purchase"
import { bridge } from "../lib/bridge"
import { useConfirm } from "~/components/ConfirmDialog"
import { formatDate, formatDateTime, hasPaidLicense, isUnlicensed, licensePageTitle, planName, savedKeyNotNeededHere, statusForTenant, tenantPlanName, trialDaysLeft, trialUsedUp, useLicense } from "../lib/license"
import { otherTenantOfLicense } from "../../shared/other-tenant-restore"

type Busy = "activate" | "replace" | "deactivate" | `retry:${string}` | `share:${string}` | null

function useAction() {
  const { refresh } = useLicense()
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  const run = async (name: Busy, action: () => Promise<LicenseStatus | void>, success?: (result: LicenseStatus | void) => string | null) => {
    setBusy(name)
    setError("")
    setNotice("")
    try {
      const result = await action()
      setNotice(success?.(result) ?? "")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
      await refresh()
    }
  }
  return { busy, error, notice, run }
}

function openExternalLink(event: MouseEvent<HTMLAnchorElement>, url: string) {
  event.preventDefault()
  void bridge.app.openExternal(url)
}

/**
 * For buyers who cannot pay by card: Enterprise by quote, purchase order and invoice,
 * requested by email, as on the pricing page.
 */
function InvoiceNote() {
  return (
    <p className="text-sm text-gray-600">
      <UiText id="plans.needAnInvoiceInsteadOf" values={{ email: INVOICE_REQUEST_EMAIL }} components={{ span: <span className="font-medium text-gray-900" />, a: <a href={INVOICE_REQUEST_URL} className={linkClass} onClick={(event) => openExternalLink(event, INVOICE_REQUEST_URL)} /> }} />
    </p>
  )
}

const linkClass = "text-blue-600 underline underline-offset-4 hover:text-blue-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600"

function CommunityPlans({ beforeConnection }: { beforeConnection: boolean }) {
  const ui = useUiText()
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-3xl bg-blue-50/60 p-5">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-3 text-base font-medium text-gray-900">
          <span className="flex size-9 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
            <Sparkles className="h-4 w-4" />
          </span>
          {beforeConnection ? ui("plans.comparePlans") : ui("common.youAreOnCommunityThe")}
        </p>
        <p className="mt-2 text-sm text-gray-600">
          {ui("plans.communityCoversOneTenantWith")}
        </p>
      </div>
      <div className="w-full space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-gray-600">
          <span>{ui("plans.readyToBuy")}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void openCheckout("license-page")}>
            <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
            {ui("plans.buyNow")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => void bridge.license.open("buy", { source: "license-page" })}>
            {ui("plans.comparePlans")}
          </Button>
        </div>
        <InvoiceNote />
        <p className="text-sm text-gray-600">
          <a href="https://www.tenuvault.com/nonprofits" className={linkClass} onClick={(event) => openExternalLink(event, "https://www.tenuvault.com/nonprofits")}>
            {ui("plans.eligibleNonprofitsCanUsePro")}
          </a>
        </p>
      </div>
    </div>
  )
}

/**
 * Swaps this machine's key for another one in the main process: the new key is activated
 * first and the saved key released only once it was accepted, so organization licenses and
 * the current key survive a refused key.
 */
function ReplaceKeyForm({ busy, onReplace }: { busy: Busy; onReplace: (key: string) => void }) {
  const ui = useUiText()
  const [newKey, setNewKey] = useState("")
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (newKey.trim()) onReplace(newKey.trim())
      }}
    >
      <Label htmlFor="replacement-key">{ui("plans.newLicenseKey")}</Label>
      <div className="flex gap-2">
        <Input
          id="replacement-key"
          autoComplete="off"
          className="font-mono"
          placeholder={ui("plans.pasteTheKeyFromYourPurchase")}
          value={newKey}
          onChange={(event) => setNewKey(event.target.value)}
          spellCheck={false}
          disabled={busy !== null}
        />
        <Button type="submit" disabled={busy !== null || !newKey.trim()}>
          {busy === "replace" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
          {ui("plans.useThisKey")}
        </Button>
      </div>
      <p className="text-xs text-gray-500">{ui("plans.theNewKeyIsActivated")}</p>
    </form>
  )
}

/**
 * A saved key that no longer licenses anything, such as an ended trial: buy a plan and
 * swap in the new key without deactivating the machine first.
 */
function InactiveKeyReplacement({ status, busy, onReplace }: { status: LicenseStatus; busy: Busy; onReplace: (key: string) => void }) {
  const ui = useUiText()
  const [replacing, setReplacing] = useState(false)
  const showPurchase = (!status.trialEndedAt || !status.tenantTrialsEnabled) && !status.tenants.some(tenant => tenant.message === TRIAL_USED_MESSAGE)
  return (
    <div className="space-y-3 rounded-3xl bg-gray-50 p-5">
      <p className="text-sm text-gray-700">
        {status.trialEndedAt
          ? status.trialEndedPlan === "msp"
            ? ui("plans.yourPlanEndedOnDate", { plan: uiKnown(trialName(status.trialEndedPlan)), date: formatDateTime(status.trialEndedAt) })
            : ui("plans.yourPlanEndedOnDateOne", { plan: uiKnown(trialName(status.trialEndedPlan)), date: formatDateTime(status.trialEndedAt) })
          : ui("plans.yourSavedKeyIsNot")}
      </p>
      {status.trialEndedAt && status.tenantTrialsEnabled && <TrialActions source="license-page-trial-ended" />}
      <div className="flex flex-wrap gap-2">
        {showPurchase && <Button type="button" onClick={() => void openCheckout(status.trialEndedAt ? "license-page-trial-ended" : "license-page-inactive")}>
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
          {ui("common.buyPro")}
        </Button>}
        {!replacing && (
          <Button type="button" variant="outline" onClick={() => setReplacing(true)}>
            <KeyRound className="mr-2 h-4 w-4" aria-hidden="true" />
            {ui("plans.enterANewKey")}
          </Button>
        )}
      </div>
      {replacing && <ReplaceKeyForm busy={busy} onReplace={onReplace} />}
      {showPurchase && <InvoiceNote />}
    </div>
  )
}

/** A running no-card trial: when it ends, buying Pro, and swapping in the paid key. */
function TrialStatus({ status, busy, onReplace }: { status: LicenseStatus; busy: Busy; onReplace: (key: string) => void }) {
  const ui = useUiText()
  const [replacing, setReplacing] = useState(false)
  const daysLeft = trialDaysLeft(status)
  if (daysLeft === null || !status.trialEndsAt) return null
  return (
    <div className="space-y-3 rounded-3xl bg-blue-50/60 p-5">
      <p className="flex items-center gap-3 text-base font-medium text-gray-900">
        <span className="flex size-9 flex-shrink-0 items-center justify-center rounded-full bg-coral-500 text-white" aria-hidden="true">
          <Clock className="h-4 w-4" />
        </span>
        {ui("plans.yourPlanEndsOnDate", { plan: uiKnown(trialName(status.plan)), date: formatDateTime(status.trialEndsAt), count: daysLeft })}
      </p>
      <p className="text-sm text-gray-600">
        {ui("plans.nothingIsChargedWhenIt")}
      </p>
      {status.tenantTrialsEnabled && <TrialActions source="license-page-trial" />}
      <div className="flex flex-wrap gap-2">
        {!status.tenantTrialsEnabled && <Button type="button" onClick={() => void openCheckout("license-page-trial")}>
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />{ui("common.buyPro")}
        </Button>}
        <Button type="button" variant="outline" onClick={() => void openCheckout("license-page-trial", { plan: "msp" })}>
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
          {ui("plans.buyMsp")}
        </Button>
        {!replacing && (
          <Button type="button" variant="ghost" onClick={() => setReplacing(true)}>
            <KeyRound className="mr-2 h-4 w-4" aria-hidden="true" />
            {ui("plans.enterYourNewKey")}
          </Button>
        )}
      </div>
      {replacing && <ReplaceKeyForm busy={busy} onReplace={onReplace} />}
      {!status.tenantTrialsEnabled && <InvoiceNote />}
    </div>
  )
}

function TenantRow({
  tenant,
  name,
  busy,
  onRetry,
  onShare,
  choicePending,
}: {
  tenant: TenantLicenseStatus
  name: string | undefined
  busy: Busy
  onRetry: () => void
  onShare: (shared: boolean) => void
  choicePending: boolean
}) {
  const ui = useUiText()
  const organization = tenant.entitled && tenant.source === "tenant"
  const keyHolder = tenant.entitled && tenant.source === "key"
  return (
    <div className="space-y-2 py-4 first:pt-0 last:pb-0">
      <div className="flex items-center gap-4">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-gray-900">{name ?? tenant.tenantId}</p>
          <p className="truncate font-mono text-xs text-gray-500">{tenant.tenantId}</p>
        </div>
        {tenant.entitled ? (
          <Badge variant="green">{tenant.trial ? tenantPlanName(tenant) : organization ? ui("plans.activeThroughYourOrganizationPlan", { plan: planName(tenant.plan) }) : ui("plans.activePlan", { plan: planName(tenant.plan) })}</Badge>
        ) : tenant.plan === "community" && !choicePending ? (
          <Badge variant="gray">{ui("common.communityFree")}</Badge>
        ) : tenant.signedIn ? (
          <Badge variant="orange">{ui("plans.notActive")}</Badge>
        ) : (
          <Badge variant="gray">{ui("common.notSignedIn")}</Badge>
        )}
        {tenant.signedIn && !tenant.entitled && (
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={onRetry}>
            {busy === `retry:${tenant.tenantId}` ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
            {ui("common.retry")}
          </Button>
        )}
      </div>
      {tenant.entitled && tenant.source !== "trial" && <TenantPlanFeatures tenant={tenant} />}
      {tenant.entitled && tenant.expiresAt && (
        <p className="text-xs text-gray-500">
          {tenant.validUntil && <>{tenant.trial ? ui("common.trialEndsDate", { date: formatDateTime(tenant.validUntil) }) : ui("common.validUntilDate", { date: formatDate(tenant.validUntil) })} · </>}
          {ui("plans.worksOfflineUntilDate", { date: formatDateTime(tenant.expiresAt) })}
          {organization && tenant.displayKey && <> · {ui("plans.organizationLicenseKey", { key: tenant.displayKey })}</>}
        </p>
      )}
      {!tenant.entitled && tenant.message && <>
        <p className="text-xs text-orange-700">{uiKnown(trialKeyRefusalText(tenant.message))}</p>
        <TrialKeyRefusalActions message={tenant.message} tenant={tenant} source="license-page-trial-key-refused" />
      </>}
      {/* In the row, so that with several tenants it is clear which one to connect again. */}
      {!tenant.entitled && tenant.signedIn && organizationLicenseRefusal(tenant) && !installationLimit(tenant) && <p role="status" className="text-xs text-gray-700">{uiKnown(ORGANIZATION_LICENSE_GUIDANCE)}</p>}
      {!tenant.entitled && tenant.plan !== "community" && tenant.signedIn && tenant.coverageEnded && !choicePending && <p className="text-xs text-gray-600">{ui("plans.backupsOfThisTenantAre")}</p>}
      {keyHolder && (
        <div className="rounded-2xl bg-gray-50 p-4">
          <label className="flex items-center gap-2 text-sm text-gray-900">
            <Checkbox
              checked={tenant.shared === true}
              disabled={busy !== null}
              onCheckedChange={(checked) => onShare(checked === true)}
            />
            {ui("plans.letOtherAdminsInThis")}
            {busy === `share:${tenant.tenantId}` && <Loader2 className="h-4 w-4 animate-spin text-gray-400" />}
          </label>
          <p className="mt-1 text-xs text-gray-500">
            {ui("plans.anyoneWhoSignsInTo")}
          </p>
          {tenant.shareNeedsSignIn && (
            <p className="mt-1 text-xs text-orange-700"><UiText id="plans.signInToThisTenant" components={{ a: <Link to={settingsHref("signin")} className="underline" /> }} /></p>
          )}
        </div>
      )}
    </div>
  )
}

export default function LicensePage() {
  const ui = useUiText()
  const { confirm, confirmDialog } = useConfirm()
  const { status, error: statusError, refresh } = useLicense()
  const tenants = useTenants()
  const { selectedTenant } = useSelectedTenant()
  const [key, setKey] = useState("")
  const keyInput = useRef<HTMLInputElement>(null)
  const [replacingActive, setReplacingActive] = useState(false)
  const { busy, error, notice, run } = useAction()
  const checkedOnOpen = useRef(false)
  const activateKey = (value: string) =>
    void run(
      "activate",
      async () => {
        const result = await bridge.license.setKey(value)
        setKey("")
        return result
      },
      (result) =>
        result && result.tenants.some((t) => t.entitled && t.source === "key")
          ? ui("plans.licenseActivated")
          : result && savedKeyNotNeededHere(result)
            ? ui("plans.licenseKeySavedYourSigned")
            : ui("plans.licenseKeySavedItActivates"),
    )
  useEffect(() => {
    // A failed read is shown below through the provider's error.
    void refresh().catch(() => undefined)
    if (checkedOnOpen.current) return
    checkedOnOpen.current = true
    // A plan or tenant quantity changed in the customer portal under the same key only
    // reaches the cached tokens at the next periodic check, up to 6 hours later. Opening
    // this page asks the service now; failures keep the cached status shown above.
    void bridge.license.refresh().then(() => refresh()).catch(() => undefined)
  }, [refresh])

  if (!status && statusError) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 p-6">
        <Alert variant="destructive" className="max-w-md">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{ui("plans.theLicenseStatusCouldNot", { error: uiKnown(statusError) })}</AlertDescription>
        </Alert>
        <Button variant="outline" onClick={() => void refresh().catch(() => undefined)}>
          <RefreshCw className="h-4 w-4" />
          {ui("common.tryAgain")}
        </Button>
      </div>
    )
  }

  if (!status) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
      </div>
    )
  }

  // Pro restores a backup into the other tenant of its license (shared/other-tenant-restore.ts).
  const proTenants = status?.tenants.filter((tenant) => tenant.entitled && tenant.plan === "pro") ?? []
  const licensePair = proTenants.flatMap((a, index) => proTenants.slice(index + 1)
    .filter((b) => otherTenantOfLicense(proTenants, a.tenantId, b.tenantId)).map((b) => [a.tenantId, b.tenantId] as const))[0]
  const nameOf = (tenantId: string) =>
    tenants.find((t) => t.credentials?.tenantId?.toLowerCase() === tenantId)?.name
  const tenantRows: TenantLicenseStatus[] = [...status.tenants]
  for (const profile of tenants) {
    const id = profile.credentials?.tenantId.toLowerCase()
    if (id && !tenantRows.some(row => row.tenantId.toLowerCase() === id)) {
      tenantRows.push({
        tenantId: id, signedIn: false, activated: false, entitled: false,
        source: null, plan: null, tenants: null, expiresAt: null, validUntil: null, trial: false, shared: null,
        shareNeedsSignIn: false, displayKey: null, message: ui("plans.signInToCheckThis"),
      })
    }
  }
  const signedIn = status.tenants.filter((t) => t.signedIn).length

  const activate = () => activateKey(key.trim())
  const replaceKey = (newKey: string) =>
    void run(
      "replace",
      () => bridge.license.replaceKey(newKey),
      (result) =>
        result && result.tenants.some((t) => t.entitled && t.source === "key")
          ? ui("plans.yourNewLicenseIsActive")
          : result && savedKeyNotNeededHere(result)
            ? ui("plans.licenseKeySavedYourSigned")
            : ui("plans.yourNewLicenseKeyIs"),
    )
  const deactivate = async () => {
    if (!(await confirm({ title: ui("plans.deactivateThisMachine2"), description: ui("plans.backupsThatRequireThisLicense"), confirmLabel: ui("plans.deactivate"), destructive: true }))) return
    void run("deactivate", () => bridge.license.deactivate(), () =>
      status.hasKey
        ? ui("plans.thisMachineWasDeactivatedYou")
        : ui("plans.thisMachineWasDeactivated"),
    )
  }
  const retry = (tenantId: string) =>
    void run(`retry:${tenantId}`, () => bridge.license.retry(tenantId), (result) =>
      result?.tenants.find((t) => t.tenantId === tenantId)?.entitled ? ui("plans.licenseActivatedForThisTenant") : null,
    )
  const share = (tenantId: string, shared: boolean) =>
    void run(`share:${tenantId}`, () => bridge.license.setShared(tenantId, shared), () =>
      shared
        ? ui("plans.otherAdminsInThisTenantCan")
        : ui("plans.otherAdminsInThisTenant"),
    )

  // The heading and its icon describe the selected tenant's coverage; the rows below list every tenant.
  const summary = statusForTenant(status, selectedTenant?.credentials?.tenantId)
  // Active tenants of the license the heading describes. A selected tenant trial covers that
  // tenant alone; a selected key tenant shares the saved key with its other activations. Without a
  // scoped summary: this machine's key, or its trials when no key is saved.
  const scopedSource = summary !== status ? summary.tenants[0]?.source : undefined
  const activeKeyTenants = scopedSource === "trial" ? 1
    : status.tenants.filter((t) => t.entitled && (scopedSource
      ? t.source === scopedSource
      : t.source === "key" || !status.hasKey && t.source === "trial")).length
  const beforeConnection = !tenants.length && !status.tenants.length && isUnlicensed(status)
  const title = beforeConnection ? ui("plans.alreadyBoughtALicense") : licensePageTitle(summary)
  // A tenant row below already shows the refused trial key's message with Buy Pro.
  const trialKeyRefusedInRow = status.tenants.some(t => !t.entitled && t.message?.includes(TRIAL_USED_MESSAGE))
  // After a used trial the page offers Buy Pro once: not when the ended notice above the page,
  // a trial card below or a refused trial key's message already carries it.
  const trialUsed = trialUsedUp(status)
  const open = status.tenants.filter(t => t.signedIn && !t.entitled)
  const organizationOnly = open.length > 0 && open.every(organizationLicenseRefusal)
  const endedMspTrial = open.find(t => t.trialPlan === "msp")
  const buyAfterTrial = trialUsed && !trialEndVisible(status)
    && !status.tenants.some(t => t.source === "trial" || t.trialCanExtend && t.trialAcknowledged)
    && ![error, status.keyMessage, signedIn > 0 ? status.message : null].some(message => message?.includes(TRIAL_USED_MESSAGE))
    && !trialKeyRefusedInRow

  return (
    <div className="max-w-5xl space-y-6 p-6 lg:p-8">
      {confirmDialog}
      <div>
        <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.license")}</h1>
        <p className="mt-2 max-w-3xl text-base text-gray-500">
          {beforeConnection ? firstTenantPlan(status.tenantTrialsEnabled)
            : ui("plans.tenuvaultChecksEachTenantsPlan")}
        </p>
        <p className="mt-2 text-sm text-gray-600">
          {ui("plans.communityAndProCoverTenants")}
        </p>
      </div>

      <Card>
        <CardHeader className="p-7 pb-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <CardTitle className="flex items-center gap-3 text-2xl font-medium">
                <span className="flex size-10 flex-shrink-0 items-center justify-center rounded-full bg-secondary" aria-hidden="true">
                  {summary.plan ? (
                    <BadgeCheck className="h-[18px] w-[18px] text-green-600" />
                  ) : (
                    <KeyRound className="h-[18px] w-[18px] text-gray-600" />
                  )}
                </span>
                {title}
              </CardTitle>
              {status.validUntil && (
                <p className="mt-2 text-base font-medium text-gray-900">
                  {ui("plans.earliestLicenseExpiryValidUntil", { count: new Set(status.tenants.map((t) => t.validUntil).filter(Boolean)).size, validUntil: formatDate(status.validUntil) })}
                </p>
              )}
              <CardDescription className="mt-2">
                {beforeConnection ? ui("plans.ifYouAlreadyBoughtA") : isUnlicensed(status)
                  ? organizationOnly && open.some(installationLimit)
                    ? ui("plans.deactivateAnInstallationYouNo")
                    : organizationOnly
                      ? ui("plans.pasteALicenseKeyOr")
                      : trialUsed
                        ? endedMspTrial
                          ? ui("plans.pasteYourLicenseKeyOr")
                          : ui("plans.pasteYourLicenseKeyOrBuy")
                        : status.tenantTrialsEnabled ? ui("plans.pasteTheLicenseKeyFrom") : ui("plans.pasteTheLicenseKeyFromYour")
                  : summary.plan
                    ? <>{ui("plans.yourLicenseCoversCountTenants", { count: summary.tenantLimit ?? 1 })} {ui("plans.countAreActiveOnThis", { count: activeKeyTenants })}</>
                    : savedKeyNotNeededHere(status)
                      ? ui("plans.aTenantAdminSharedTheir")
                      : hasPaidLicense(status)
                        ? ui("plans.aTenantAdminSharedTheir")
                        : status.keyState === "failed"
                          ? ui("plans.yourSavedKeyIsNotActive")
                          : status.keyState === "pending"
                            ? signedIn === 0
                              ? ui("plans.yourKeyIsSavedIt")
                              : ui("plans.yourKeyIsSavedBut")
                            : ui("plans.yourOrganizationLicenseIsNot")}
              </CardDescription>
            </div>
            {summary.plan && <Badge variant="secondary">{summary.trial ? uiKnown(trialName(summary.plan, true)) : planName(summary.plan)}</Badge>}
          </div>
        </CardHeader>
        <CardContent className="space-y-5 px-7 pb-7">
          {status.offline && (
            <Alert>
              <WifiOff className="h-4 w-4" />
              <AlertDescription>
                {ui("plans.theLicensingServiceCouldNot")}
              </AlertDescription>
            </Alert>
          )}
          {(status.keyMessage || (status.message && signedIn > 0)) && (
            <Alert>
              <AlertTriangle className="h-4 w-4 text-amber-600" />
              <AlertDescription>{uiKnown(trialKeyRefusalText(status.keyMessage ?? status.message ?? ""))}
                {!trialKeyRefusedInRow && <TrialKeyRefusalActions message={status.keyMessage ?? status.message ?? ""} source="license-page-trial-key-refused" />}
              </AlertDescription>
            </Alert>
          )}

          {isUnlicensed(status) && !status.tenantTrialsEnabled && <CommunityPlans beforeConnection={beforeConnection} />}
          <TenantTrialOptions guidanceInRows />
          {buyAfterTrial && <TrialActions tenant={endedMspTrial} source="license-page-trial-used" />}
          {status.tenants.filter(t => t.source === "trial" || t.trialCanExtend && t.trialAcknowledged).map(t => <TenantTrialCard key={t.tenantId} tenant={t} allowUnknownContactRemoval />)}
          {status.trial && !status.tenants.some(t => t.source === "trial") && <TrialStatus status={status} busy={busy} onReplace={replaceKey} />}
          {savedKeyNotNeededHere(status) ? (
            <p className="text-sm text-gray-600">
              {ui("plans.yourSignedInTenantsAre")}
            </p>
          ) : status.hasKey && !status.trial && status.keyState !== "active" && <InactiveKeyReplacement status={status} busy={busy} onReplace={replaceKey} />}

          {status.hasKey ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-gray-50 px-5 py-4">
                <div>
                  <div className="text-xs font-medium text-gray-500">{ui("plans.licenseKey")}</div>
                  <div className="mt-1 font-mono text-sm text-gray-900">{status.keyHint}</div>
                </div>
                {status.keyState === "active" && !status.trial && !replacingActive && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setReplacingActive(true)}>
                    <KeyRound className="mr-2 h-4 w-4" aria-hidden="true" />
                    {ui("plans.useADifferentKey")}
                  </Button>
                )}
              </div>
              {replacingActive && <ReplaceKeyForm busy={busy} onReplace={replaceKey} />}
            </div>
          ) : (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault()
                if (key.trim()) activate()
              }}
            >
              <Label htmlFor="license-key">{ui("plans.licenseKey")}</Label>
              <div className="flex gap-2">
                <Input
                  id="license-key"
                  ref={keyInput}
                  name="license-key"
                  autoComplete="off"
                  className="font-mono"
                  placeholder={ui("plans.pasteTheKeyFromYour")}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  spellCheck={false}
                  disabled={busy !== null}
                />
                <Button type="submit" disabled={busy !== null || !key.trim()}>
                  {busy === "activate" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
                  {ui("plans.activate")}
                </Button>
              </div>

              <p className="text-xs text-gray-500">
                <UiText id="plans.licensedThroughYourOrganizationSign" components={{ a: <Link to="/portal/onboarding" className="text-blue-600 hover:underline" /> }} />
              </p>
            </form>
          )}

          {error && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{uiKnown(trialKeyRefusalText(error))}
                {!trialKeyRefusedInRow && <TrialKeyRefusalActions message={error} tenant={status.tenants.find(tenant => tenant.message === error)} source="license-page-trial-key-refused" />}
              </AlertDescription>
            </Alert>
          )}
          {notice && (
            <Alert>
              <CheckCircle2 className="h-4 w-4 text-green-600" />
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap gap-2">
            {status.hasKey && (
              <Button variant="outline" onClick={() => void bridge.license.open("portal")}>
                <ExternalLink className="mr-2 h-4 w-4" />
                {ui("plans.manageSubscription")}
              </Button>
            )}
            {!isUnlicensed(status) && (
              <Button variant="ghost" disabled={busy !== null} onClick={deactivate}>
                {busy === "deactivate" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {ui("plans.deactivateThisMachine")}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {tenantRows.length > 0 && (
        <Card>
          <CardHeader className="p-7 pb-4">
            <div className="flex flex-wrap items-center justify-between gap-3"><CardTitle className="text-xl font-medium">{ui("common.tenants")}</CardTitle><CommunityTenantChoiceButton /></div>
            <CardDescription>
              {ui("plans.theLicenseStateOfEvery")}
            </CardDescription>
          </CardHeader>
          <CardContent className="px-7 pb-7">
            <div className="divide-y divide-gray-100">
              {tenantRows.map((tenant) => (
                <TenantRow
                  key={tenant.tenantId}
                  tenant={tenant}
                  choicePending={status.communityChoicePendingTenantIds?.includes(tenant.tenantId) ?? false}
                  name={nameOf(tenant.tenantId)}
                  busy={busy}
                  onRetry={() => retry(tenant.tenantId)}
                  onShare={(shared) => share(tenant.tenantId, shared)}
                />
              ))}
            </div>
            {proTenants.length > 0 && (
              <p className="mt-4 rounded-xl bg-gray-50 p-4 text-sm text-gray-700" data-testid="other-tenant-restore">
                {licensePair
                  ? ui("plans.backupsOfFirstCanBe", { first: nameOf(licensePair[0]) ?? licensePair[0], second: nameOf(licensePair[1]) ?? licensePair[1] })
                  : ui("plans.proRestoresABackupInto")}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-gray-500">
        {ui("plans.tenantTrialsStoreAKeyed")}
        {!status.persisted &&
          <>{" "}{ui("plans.secureStorageIsNotAvailable")}</>}
      </p>

      <p className="text-xs text-gray-500">
        <UiText id="plans.officialTenuvaultBuildsAreLicensed" values={{ agreement: <LicenseAgreementLink label={ui("plans.licenseAgreementInline")} /> }} />
      </p>
    </div>
  )
}
