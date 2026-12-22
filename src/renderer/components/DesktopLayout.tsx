import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { SidebarPages, sidebarLinkClass } from "./SidebarPages"
import { useSidebarDensity } from "../lib/sidebar-density"
import { trialName, trialEndWhen, installationLimit, organizationLicenseRefusal } from "../../shared/trial-notices"
import { Button } from "~/components/ui/button"
import { openCheckout } from "../lib/purchase"
import { durationText } from "../lib/duration"
import { TenantTrialNotices, TrialActions, TrialUsage, TrialChanges, trialEndVisible } from "./TenantTrial"
import { CommunityChoiceBanner } from "./CommunityTenantPicker"
import { isAppBackupPath, desktopRouteBoundaryKey } from "../lib/app-backup-route"
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Link, Outlet, useLocation } from "react-router-dom"
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  Ellipsis,
  Clock,
  ExternalLink,
  KeyRound,
  LifeBuoy,
  MessageSquareHeart,
  Settings,
  Unplug,
  Sparkles,
} from "lucide-react"
import { FloatingProgress } from "~/components/backup/floating-progress"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { cn } from "~/lib/utils"
import { BrandMark } from "./BrandMark"
import { ErrorBoundary } from "./ErrorBoundary"
import { communityBannerVisible, earliestExpiringTenant, formatDate, formatDateTime, hasPaidLicense, inactiveTenantNotice, isUnlicensed, licenseChipState, licenseExpiryWarning, offlineDeadline, statusForTenant, trialEndedNotice, trialReminder, unlicensedTenants, useLicense } from "../lib/license"
import { PlanPromptButton } from "./PlanPromptButton"
import { trialOfferEligible, useTrialOfferHidden } from "../lib/trial-offer"
import { PurchaseKeyWatcher } from "./PurchaseKeyWatcher"
import { toast, Toaster } from "../lib/toast"
import { bridge } from "../lib/bridge"
import { FrameworkJobNotifier } from "../lib/framework-jobs"
import { CisJobNotifier } from "../lib/cis-jobs"
import { BackgroundTasksPanel } from "./BackgroundTasksPanel"
import { useScoreInvalidation } from "../features/scores/invalidate"
import { DriftScanNotifier } from "../lib/drift-jobs"
import { setupCallUrl } from "../../shared/setup-call"
import { SignInBanner } from "./SignInBanner"
import { ChooseSignInMethodBanner } from "./ChooseSignInMethodCard"
import { SupportDialog } from "./SupportDialog"
import { FeedbackDialog } from "./FeedbackDialog"
import { feedbackPageLabel, type FeedbackSnapshot } from "../../shared/feedback"
import { TenantSwitcher } from "./TenantSwitcher"
import { UpdateSidebarLabel } from "./UpdateSidebarLabel"
import { WhatsNewAnnouncement, WhatsNewDialog } from "./WhatsNewDialog"
import { useWhatsNew } from "../lib/whats-new"
import { TenantAccessNotice } from "./TenantAccessNotice"
import { McpSidebarIndicator } from "./McpSidebarIndicator"
import { NAV_PLAN_FEATURES, NavPlanBadge } from "./NavPlanBadge"
import { OibJobIndicator } from "./oib/JobIndicator"
import { firstConnected } from "../lib/return-focus"

/** A calm pill inside the content padding: tinted surface, round icon, round arrow action. */
function BannerLink({ tone, icon, children, action, onDismiss, dismissing }: { tone: "coral" | "amber" | "neutral"; icon: ReactNode; children: ReactNode; action?: ReactNode; onDismiss?: () => void; dismissing?: boolean }) {
  const ui = useUiText()
  return (
    <div className="px-6 pt-5 lg:px-8">
      <div className={cn("flex items-center gap-2 rounded-3xl", action && "flex-wrap", tone === "neutral" ? "bg-gray-100 text-gray-700" : tone === "amber" ? "bg-amber-50" : "bg-blue-50")}>
        <Link
          to="/license"
          className={cn(
            "group flex min-w-0 flex-1 items-center gap-3 rounded-3xl py-2 pl-2 pr-2 text-sm font-medium transition-shadow hover:shadow-[0_6px_20px_-8px_rgba(22,21,20,0.25)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
            action && "basis-72",
            tone === "neutral" ? "bg-gray-100 text-gray-700" : tone === "coral" ? "bg-blue-50 text-gray-900" : "bg-amber-50 text-amber-900",
          )}
        >
          <span
            className={cn(
              "flex size-9 flex-shrink-0 items-center justify-center rounded-full",
              tone === "neutral" ? "bg-white text-gray-600" : tone === "coral" ? "bg-coral-500 text-white" : "bg-card text-amber-700",
            )}
            aria-hidden="true"
          >
            {icon}
          </span>
          <span className="min-w-0 flex-1">{children}</span>
          <span
            className={cn("flex size-9 flex-shrink-0 items-center justify-center rounded-full transition-transform motion-safe:group-hover:translate-x-0.5", tone === "neutral" ? "bg-white text-gray-600" : "bg-primary text-primary-foreground")}
            aria-hidden="true"
          >
            <ArrowRight className="h-4 w-4" />
          </span>
        </Link>
        {action && <span className={cn("min-w-0 max-w-full", !onDismiss && "mr-2")}>{action}</span>}
        {onDismiss && <button type="button" onClick={onDismiss} disabled={dismissing} className="mr-2 shrink-0 rounded-full px-3 py-2 text-sm font-medium hover:bg-gray-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">{ui("common.dismiss")}</button>}
      </div>
    </div>
  )
}

/** A trial notice: what it says, Buy Pro, Details and Dismiss. */
function TrialBanner({ urgent, source, onDismiss, dismissing, children, endsAt, tenantId }: {
  tenantId?: string
  endsAt?: string
  urgent: boolean
  source: string
  onDismiss: () => void
  dismissing: boolean
  children: ReactNode
}) {
  const ui = useUiText()
  const { status } = useLicense()
  const tenant = status?.tenants.find(t => (!tenantId || t.tenantId === tenantId) && t.trialEndsAt === endsAt && (t.source === "trial" || !t.entitled))
  return (
    <div className="px-6 pt-5 lg:px-8">
      <div role="status" className={cn("flex flex-wrap items-start gap-3 rounded-3xl p-3 text-sm font-medium", urgent ? "bg-amber-50 text-amber-900" : "bg-blue-50 text-gray-900")}>
        <span className={cn("flex size-9 flex-shrink-0 items-center justify-center rounded-full", urgent ? "bg-card text-amber-700" : "bg-coral-500 text-white")} aria-hidden="true">
          <Clock className="h-4 w-4" />
        </span>
        <div className="min-w-0 basis-full sm:basis-72 flex-1">{children}</div>
        {status?.tenantTrialsEnabled ? <div className="min-w-0 basis-full"><TrialActions key={tenant?.tenantId ?? source} tenant={tenant} source={source} /></div> : <Button className="bg-coral-500 text-white hover:bg-coral-600" type="button" size="sm" onClick={() => void openCheckout(source)}>
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />{ui("common.buyPro")}
        </Button>}
        <Link to="/license" className="rounded-full px-3 py-2 text-sm font-medium hover:bg-white/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
          {ui("common.details")}
        </Link>
        <button type="button" onClick={onDismiss} disabled={dismissing} className="shrink-0 rounded-full px-3 py-2 text-sm font-medium hover:bg-white/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">{ui("common.dismiss")}</button>
      </div>
    </div>
  )
}

/** Day 20 and day 27 of the no-card trial: when it ends, and the checkout that keeps Pro. */
export function TrialReminderBanner({ reminder, onDismiss, dismissing }: {
  reminder: NonNullable<ReturnType<typeof trialReminder>>
  onDismiss: () => void
  dismissing: boolean
}) {
  const ui = useUiText()
  const { status } = useLicense()
  const tenant = status?.tenants.find(t => t.source === "trial" && t.tenantId === reminder.tenantId)
  const final = reminder.stage === "day-27"
  const plan = uiKnown(trialName(tenant?.plan))
  const date = formatDate(reminder.endsAt)
  const when = reminder.daysLeft === 1 ? trialEndWhen(Date.parse(reminder.endsAt)) : undefined
  return (
    <TrialBanner tenantId={reminder.tenantId} endsAt={reminder.endsAt} urgent={final} source={`trial-${reminder.stage}`} onDismiss={onDismiss} dismissing={dismissing}>
      <p>{when === undefined ? ui("shell.yourPlanEndsInCount", { plan, count: reminder.daysLeft, date })
        : when === "today" ? ui("shell.yourPlanEndsTodayOn", { plan, date })
        : when === "tomorrow" ? ui("shell.yourPlanEndsTomorrowOn", { plan, date })
        : ui("shell.yourPlanEndsOnDate", { plan, date })}</p>
      {tenant && status?.tenantTrialsEnabled && <TrialUsage tenant={tenant} />}
      {reminder.tenantTrial ? <TrialChanges tenantId={tenant?.tenantId} /> : final
        ? ui("shell.buyProNowToKeep")
        : ui("shell.buyProToKeepDaily")}
    </TrialBanner>
  )
}

/** After the no-card trial: what continues, and the checkout that brings Pro back. */
function TrialEndedBanner({ endedAt, onDismiss, dismissing }: {
  endedAt: string
  onDismiss: () => void
  dismissing: boolean
}) {
  const ui = useUiText()
  const { status } = useLicense()
  return (
    <TrialBanner urgent source="trial-ended" onDismiss={onDismiss} dismissing={dismissing}>
      {ui("shell.yourTrialEndedPlanEnded", { trialEndedPlan: uiKnown(trialName(status?.trialEndedPlan)), endedAt: formatDate(endedAt) })}
    </TrialBanner>
  )
}

function LicenseBanner() {
  const ui = useUiText()
  const { status } = useLicense()
  const { pathname } = useLocation()
  const [dismissedAt, setDismissedAt] = useState<string>()
  const [trialDismissedAt, setTrialDismissedAt] = useState<string>()
  const [preferencesLoaded, setPreferencesLoaded] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const tenants = useTenants()
  const { selectedTenant } = useSelectedTenant()
  const trialOfferHidden = useTrialOfferHidden()
  useEffect(() => {
    let active = true
    void bridge.preferences.get().then((preferences) => {
      if (!active) return
      setDismissedAt(preferences.communityBannerDismissedAt)
      setTrialDismissedAt(preferences.trialReminderDismissedAt)
    }).catch((error: unknown) => {
      if (active) toast(error instanceof Error ? error.message : ui("shell.couldNotLoadPreferences"), "error")
    }).finally(() => {
      if (active) setPreferencesLoaded(true)
    })
    return () => { active = false }
  }, [])
  const dismiss = async () => {
    setDismissing(true)
    try {
      const preferences = await bridge.preferences.set({ communityBannerDismissedAt: new Date().toISOString() })
      setDismissedAt(preferences.communityBannerDismissedAt)
    } catch (error) {
      toast(error instanceof Error ? error.message : ui("shell.couldNotDismissTheCommunity"), "error")
    } finally {
      setDismissing(false)
    }
  }
  const dismissTrial = async () => {
    setDismissing(true)
    try {
      const preferences = await bridge.preferences.set({ trialReminderDismissedAt: new Date().toISOString() })
      setTrialDismissedAt(preferences.trialReminderDismissedAt)
    } catch (error) {
      toast(error instanceof Error ? error.message : ui("shell.couldNotDismissTheTrial"), "error")
    } finally {
      setDismissing(false)
    }
  }
  if (!status || (status.communityChoicePendingTenantIds?.length ?? 0) > 1) return null
  if (trialEndVisible(status) || status.tenants.some(t => t.entitled && t.source === "trial" && !t.trialAcknowledged)) return null
  if (isUnlicensed(status) && unlicensedTenants(status).length === 0) {
    // The start pages only: the all-tenants overview, or the dashboard for a single tenant.
    const startPage = pathname === "/portal/overview" || pathname === "/portal/dashboard"
    if ((!selectedTenant && !tenants.length) || !startPage || !preferencesLoaded || !communityBannerVisible(dismissedAt)) return null
    // The dashboard's trial card makes the same offer for the tenant shown there, so the banner
    // waits for the dismissed tenants and stays away while the card is offered.
    if (pathname === "/portal/dashboard") {
      const shown = (selectedTenant ?? tenants[0])?.credentials?.tenantId ?? ""
      if (!trialOfferHidden || trialOfferEligible(status, shown, trialOfferHidden)) return null
    }
    const community = status.tenants.find(t => t.signedIn && !t.entitled && t.plan === "community")
    const offerTrial = community && trialOfferEligible(status, community.tenantId, [])
    const trialNotice = community?.trialRefusalPermanent && !community.trialCanResume ? community.trialRefusal : null
    return (
      <BannerLink tone="neutral" icon={<Sparkles className="h-4 w-4" />} onDismiss={() => void dismiss()} dismissing={dismissing}>
        {installationLimit(community) ? uiKnown(community?.message) : organizationLicenseRefusal(community)
          ? ui("shell.youAreOnCommunityThe")
          : <>{ui("common.youAreOnCommunityThe")}{" "}{uiKnown(trialNotice) ?? (offerTrial ? ui("shell.tryProFreeWithNo") : status.trialHealthUnavailable ? ui("shell.couldNotCheckTrialAvailability") : ui("shell.openLicenseToComparePlans"))}</>}
      </BannerLink>
    )
  }
  const inactive = unlicensedTenants(status)
  const tenantTrialHistory = status.tenants.some(t => t.trialEndsAt && (t.source === "trial" || !t.entitled))
  const ended = preferencesLoaded && !tenantTrialHistory ? trialEndedNotice(status, trialDismissedAt) : null
  if (ended) {
    return <TrialEndedBanner endedAt={ended.endedAt} onDismiss={() => void dismissTrial()} dismissing={dismissing} />
  }
  if (inactive.length > 0) {
    // Without a paid license, Pro is what covers the tenant: the trial, Buy Pro after it, or the plans.
    const buy = hasPaidLicense(status) ? undefined : <PlanPromptButton plan="pro" source="not-covered" tenantId={inactive.length === 1 ? inactive[0]!.tenantId : null} size="sm" />
    return (
      <BannerLink tone="amber" icon={<AlertTriangle className="h-4 w-4" />} action={buy}>
        {ui("shell.countSignedInTenantsAre", { count: inactive.length })} {inactiveTenantNotice(inactive)}
      </BannerLink>
    )
  }
  const keyExpiry = licenseExpiryWarning(status)
  // Offline, tokens run out: warn two days ahead so the admin can reconnect in time.
  // Whichever deadline comes first is shown when both apply.
  const offline = offlineDeadline(status)
  if (offline && (!keyExpiry || !status.validUntil || Date.parse(offline) < Date.parse(status.validUntil))) {
    return (
      <BannerLink tone="amber" icon={<AlertTriangle className="h-4 w-4" />}>
        {ui("shell.tenuvaultCouldNotReachThe", { offline: formatDateTime(offline) })}
      </BannerLink>
    )
  }
  // validUntil leaves out the trial key, so another license's expiry is shown next to
  // the trial reminder rather than hidden behind it.
  let expiry: ReactNode = null
  if (keyExpiry && status.validUntil) {
    const shared = earliestExpiringTenant(status)?.source === "tenant"
    const date = formatDate(status.validUntil)
    expiry = (
      <BannerLink tone="amber" icon={<AlertTriangle className="h-4 w-4" />}>
        {keyExpiry === "expired"
          ? shared ? ui("shell.theLicenseSharedByYour", { date }) : ui("shell.yourLicenseKeyExpiredOn", { date })
          : shared ? ui("shell.theLicenseSharedByYourOrganization", { date }) : ui("shell.yourLicenseKeyExpiresOn", { date })}{" "}
        {status.plan === "msp" ? ui("shell.mspFeaturesStopUnlessIt") : ui("shell.proFeaturesStopUnlessIt")}
      </BannerLink>
    )
  }
  const reminder = preferencesLoaded ? trialReminder(status, trialDismissedAt) : null
  if (!reminder) return expiry
  return (
    <>
      <TrialReminderBanner reminder={reminder} onDismiss={() => void dismissTrial()} dismissing={dismissing} />
      {expiry}
    </>
  )
}

/** Runs after the next paint, so a closed menu is gone from the window (and from a feedback screenshot). */
function afterPaint(run: () => void) {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(run))
  else setTimeout(run, 0)
}

/**
 * More at the foot of the sidebar: the release notes and feedback, with Support as the panel's last
 * row. It opens upward with the same motion as the tenant switcher. The release notes keep
 * their dot on the More entry while an installed build is unseen. A chosen item runs once the menu has
 * closed and painted, and the dialog it opens hands focus back to More. Until that item has done its
 * work (for Share feedback, until the window is captured) More does not open again, so the menu can
 * never be in the feedback screenshot.
 */
function MoreMenu({ onWhatsNew, onFeedback, onSupport, launching, busy, trigger }: {
  /** Set while a chosen item launches. Owned by DesktopLayout, so it outlives a sidebar that unmounts meanwhile. */
  launching: RefObject<boolean>
  /** True while More must stay closed: an item is launching, or a feedback capture started anywhere is pending. */
  busy: () => boolean
  /** The More button, owned by DesktopLayout so dialogs can return focus to the current one. */
  trigger: RefObject<HTMLButtonElement | null>
  /** The items' actions and dialogs live in DesktopLayout too, so a queued item still runs if the sidebar unmounts first. */
  onWhatsNew: (opener: HTMLElement | null) => void
  onFeedback: (opener: HTMLElement | null) => Promise<void>
  onSupport: (opener: HTMLElement | null) => void
}) {
  const ui = useUiText()
  const { state } = useWhatsNew()
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const pending = useRef<(() => void | Promise<void>) | null>(null)
  // The first item chosen wins: the closing menu stays on screen for its exit animation, and a second
  // choice made then (or while the first is still launching) is ignored. So is a choice in a menu that
  // was dismissed (Escape, a click outside) and is only still on screen while it animates out.
  const choose = (run: () => void | Promise<void>) => (event: Event) => {
    if (!open || busy()) {
      event.preventDefault()
      return
    }
    pending.current = run
    launching.current = true
  }
  const unseen = Boolean(state?.hasUnseen)
  return (
    <>
      <DropdownMenu open={open} onOpenChange={(next) => { if (!next || !busy()) setOpen(next) }}>
        <DropdownMenuTrigger asChild>
          <button ref={trigger} type="button" className={sidebarLinkClass(pathname === "/portal/mcp" || pathname.startsWith("/license"))}>
            <Ellipsis className="size-[18px]" aria-hidden="true" />
            {ui("shell.more")}
            <McpSidebarIndicator pendingOnly />
            {unseen && <span className="sr-only">{ui("shell.newChangesSinceYouLast")}</span>}
            {unseen && <span aria-hidden="true" className="ml-auto size-2 rounded-full bg-blue-600" />}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={6}
          className="tv-pop max-h-[var(--radix-dropdown-menu-content-available-height)] w-72 overflow-y-auto rounded-[1.375rem] p-0"
          onCloseAutoFocus={() => {
            const run = pending.current
            pending.current = null
            if (!run) return
            afterPaint(() => {
              void Promise.resolve(run()).catch(() => undefined).finally(() => { launching.current = false })
            })
          }}
        >
          <div className="space-y-px border-b p-1.5">
            <DropdownMenuItem asChild className="gap-3 rounded-2xl px-3 py-2">
              <Link to="/portal/mcp"><Unplug aria-hidden="true" />{ui("common.localMcp")}<McpSidebarIndicator /><NavPlanBadge features={NAV_PLAN_FEATURES["/portal/mcp"]!} /></Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild className="gap-3 rounded-2xl px-3 py-2">
              <Link to="/license"><KeyRound aria-hidden="true" />{ui("common.license")}<LicenseNavBadge /></Link>
            </DropdownMenuItem>
          </div>
          <div className="space-y-px p-1.5">
            <DropdownMenuItem onSelect={choose(() => onWhatsNew(trigger.current))} className="gap-3 rounded-2xl px-3 py-2">
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              {ui("common.whatsNew")}
              {unseen && <><span aria-hidden="true" className="ml-auto size-2 rounded-full bg-blue-600" /><span className="sr-only">{ui("shell.newChangesSinceYouLast")}</span></>}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={choose(() => onFeedback(trigger.current))} className="gap-3 rounded-2xl px-3 py-2">
              <MessageSquareHeart className="h-4 w-4" aria-hidden="true" />
              {ui("common.shareFeedback")}
            </DropdownMenuItem>
          </div>
          <div className="border-t bg-secondary/60 p-1.5">
            <DropdownMenuItem onSelect={choose(() => onSupport(trigger.current))} className="group/support gap-3 rounded-2xl px-2 py-2">
              <span aria-hidden="true" className="flex size-8 flex-shrink-0 items-center justify-center rounded-full border bg-card text-muted-foreground"><LifeBuoy className="h-4 w-4" /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{ui("common.support")}</span>
                <span className="block text-xs text-muted-foreground">{ui("shell.documentationContactOptionsAndA")}</span>
              </span>
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground motion-safe:transition-transform motion-safe:group-focus/support:translate-x-0.5" />
            </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

function LicenseNavBadge() {
  const ui = useUiText()
  const { status } = useLicense()
  const { selectedTenant } = useSelectedTenant()
  if (!status) return null
  const chip = "ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium leading-4"
  const state = licenseChipState(statusForTenant(status, selectedTenant?.credentials?.tenantId))
  if (state.tone === "trial") {
    const days = state.daysLeft ?? 0
    const full = ui("shell.labelCountDaysLeft", { label: state.label, count: days })
    return <span className={cn(chip, "bg-blue-50 text-blue-700")} title={full}>
      {state.label}
      <span aria-hidden className="tabular-nums opacity-70">{durationText({ day: days })}</span>
      <span className="sr-only">{ui("shell.countDaysLeft", { count: days })}</span>
    </span>
  }
  return <span className={cn(chip, state.tone === "inactive" ? "bg-red-50 text-red-700" : "bg-secondary text-gray-700")}>{state.label}</span>
}

export function DesktopLayout() {
  const ui = useUiText()
  const { status: licenseStatus } = useLicense()
  const location = useLocation()
  const { pathname } = location
  const density = useSidebarDensity()
  const appBackupPage = isAppBackupPath(pathname)
  useScoreInvalidation()
  const [supportOpen, setSupportOpen] = useState(false)
  const [whatsNewOpen, setWhatsNewOpen] = useState(false)
  const whatsNewReturn = useRef<HTMLElement | null>(null)
  const [feedback, setFeedback] = useState<{ open: boolean; snapshot: FeedbackSnapshot | null }>({ open: false, snapshot: null })
  const capturingFeedback = useRef(false)
  const helpLaunching = useRef(false)
  const helpTrigger = useRef<HTMLButtonElement>(null)
  const [setupHelpOpen, setSetupHelpOpen] = useState(false)
  // Dialogs opened from More or the first-run header hand focus back to the control that opened them.
  const supportReturn = useRef<HTMLElement | null>(null)
  const feedbackReturn = useRef<HTMLElement | null>(null)
  const openSupport = (opener: HTMLElement | null) => {
    supportReturn.current = opener
    setSupportOpen(true)
  }
  // The window is captured before the dialog opens, so the dialog is not in the screenshot.
  // The page is read when the capture starts: a menu choice runs after the menu's exit, and the user
  // may have moved to another page meanwhile, which is then the one in the screenshot. The count goes up
  // on every navigation, also one back to the same page or to an entry already in the history.
  const currentRoute = useRef({ pathname, count: 0 })
  // Counted when the navigation commits, before anything paints.
  useLayoutEffect(() => { currentRoute.current = { pathname: location.pathname, count: currentRoute.current.count + 1 } }, [location])
  const openFeedback = async (opener: HTMLElement | null) => {
    if (capturingFeedback.current || feedback.open) return
    capturingFeedback.current = true
    feedbackReturn.current = opener
    let snapshot: FeedbackSnapshot | null = null
    for (let attempt = 0; ; attempt++) {
      const { pathname: path, count } = currentRoute.current
      // After the page changed under two captures, the last one names no page, so it cannot name the wrong one.
      const page = attempt < 2 ? feedbackPageLabel(path) : undefined
      // The page read above paints before the window is captured. Any navigation from that read until
      // the capture returns changes the count, so the screenshot may show another page.
      await new Promise<void>((resolve) => afterPaint(resolve))
      snapshot = await bridge.feedback.capture(page).catch(() => null)
      if (page === undefined || currentRoute.current.count === count) break
      // Take it again, so the page named matches the one in the picture.
      if (snapshot) void bridge.feedback.discardCapture(snapshot.id).catch(() => undefined)
    }
    capturingFeedback.current = false
    setFeedback({ open: true, snapshot })
  }
  const focus = pathname === "/portal/onboarding"
  useEffect(() => { if (!focus) setSetupHelpOpen(false) }, [focus])
  const quiet = "rounded-full px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"

  return (
    <div className="min-h-screen bg-background">
      {/* Floating white panel on the warm canvas, 12px from the window edge; the content column starts at 17.5rem.
          The panel is wide enough for "OpenIntuneBaseline" with its fold marker, "Pro" badges and the nav's scrollbar. */}
      {focus ? (
        <header className="tv-focus-header flex items-center justify-between gap-4 px-6 pt-5 lg:px-8">
          <div className="flex items-center gap-3">
            <BrandMark className="size-9" />
            <div className="text-base font-semibold tracking-tight text-foreground">{ui("shell.tenuvault")}</div>
          </div>
          <nav aria-label={ui("shell.help")}>
            <DropdownMenu open={setupHelpOpen} onOpenChange={(open) => {
              if (!open || (!helpLaunching.current && !capturingFeedback.current)) setSetupHelpOpen(open)
            }}>
              <DropdownMenuTrigger ref={helpTrigger} className={cn(quiet, "inline-flex items-center gap-2")}>
                {ui("shell.help")} <ChevronDown className="size-4" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44 animate-none">
                <DropdownMenuItem data-setup-call="setup-header" onSelect={() => void bridge.app.openExternal(setupCallUrl("setup-header")).catch(() => undefined)}>{ui("common.freeSetupCall")}</DropdownMenuItem>
                <DropdownMenuItem asChild><Link to="/license">{ui("common.license")}</Link></DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void openFeedback(helpTrigger.current)}>{ui("common.shareFeedback")}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSupport(helpTrigger.current)}>{ui("common.support")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </nav>
        </header>
      ) : (
      <aside data-density={density} className="tv-sidebar fixed bottom-3 left-3 top-3 z-40 flex w-[16.75rem] flex-col rounded-3xl bg-card shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="tv-traffic-light-row" aria-hidden="true" />
        <div className="tv-brand flex items-center gap-3 px-5 pb-3 pt-4">
          <BrandMark className="size-9" />
          <div className="text-lg font-semibold tracking-tight text-foreground">{ui("shell.tenuvault")}</div>
        </div>

        <div className="px-3 pb-2">
          <TenantSwitcher />
        </div>

        <SidebarPages />
        <OibJobIndicator />
        <div className="mx-3 border-t pb-2 pt-1">
          <UpdateSidebarLabel />
          <div className="tv-footer flex items-center justify-between gap-1">
            <Link to="/portal/settings" className={sidebarLinkClass(pathname === "/portal/settings" || pathname.startsWith("/portal/settings/"))}>
              <Settings className="size-[18px] shrink-0" aria-hidden="true" />
              {ui("common.settings")}
            </Link>
            <MoreMenu onFeedback={openFeedback} onSupport={openSupport} onWhatsNew={(opener) => { whatsNewReturn.current = opener; setWhatsNewOpen(true) }} launching={helpLaunching} busy={() => helpLaunching.current || capturingFeedback.current} trigger={helpTrigger} />
          </div>
        </div>
      </aside>
      )}

      <div className={focus ? undefined : "pl-70"}>
        {!focus && <div className="tv-window-drag-band" aria-hidden="true" />}
        {!appBackupPage && <TenantTrialNotices showWelcome={pathname !== "/portal/onboarding" && pathname !== "/portal/dashboard" && pathname !== "/license"} />}
        {!appBackupPage && !trialEndVisible(licenseStatus) && <CommunityChoiceBanner />}
        {!appBackupPage && !focus && <LicenseBanner />}
        {!focus && <ChooseSignInMethodBanner />}
        {!focus && <SignInBanner hidden={appBackupPage} />}
        {[/portal\/backup/, /portal\/drift/, /portal\/audit/, /portal\/(governance|changes|operations|reports|alerts|sync)/].some(pattern => pattern.test(pathname)) && <TenantAccessNotice />}
        {/* Room to scroll the end of a page clear of the floating backup and activity panels while they show. */}
        <main className="pb-[calc(var(--floating-progress-offset,0px)+var(--background-tasks-offset,0px))]">
          <ErrorBoundary key={desktopRouteBoundaryKey(pathname)}>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>

      <FloatingProgress />
      <BackgroundTasksPanel />
      <Toaster />
      <PurchaseKeyWatcher />
      <FrameworkJobNotifier />
      <CisJobNotifier />
      <DriftScanNotifier />
      <WhatsNewDialog open={whatsNewOpen} onOpenChange={setWhatsNewOpen} returnFocus={firstConnected(whatsNewReturn, helpTrigger)} />
      <SupportDialog open={supportOpen} onOpenChange={setSupportOpen} returnFocus={firstConnected(supportReturn, helpTrigger)} />
      <FeedbackDialog
        open={feedback.open}
        onOpenChange={(open) => setFeedback((current) => ({ open, snapshot: open ? current.snapshot : null }))}
        snapshot={feedback.snapshot}
        returnFocus={firstConnected(feedbackReturn, helpTrigger)}
        // Support opened from the feedback dialog returns to where feedback was opened from.
        onOpenSupport={() => { supportReturn.current = feedbackReturn.current; setSupportOpen(true) }}
      />
      <WhatsNewAnnouncement />
    </div>
  )
}
