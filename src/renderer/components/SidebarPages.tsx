import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react"
import { Link, useLocation } from "react-router-dom"
import { Activity, ClipboardCheck, GitPullRequest, Building2, BookOpen, BookOpenText, Database, FileText, GitCompare, LayoutDashboard, LayoutGrid, Copy, Shield, Siren, Package, Search, Star, Settings, Unplug, KeyRound } from "lucide-react"
import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { allowsAuditLog } from "../../shared/plans"
import { tenantLicense, useLicense } from "../lib/license"
import { useSelectedTenantPlan } from "../lib/selected-plan"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { cn } from "~/lib/utils"
import { navigationFrameworks, CIS_BENCHMARKS_ROUTE } from "../../shared/frameworks/cis-internal"
import { toast } from "../lib/toast"
import { OIB_ROOT } from "./oib/routes"
import { DriftScanIndicator } from "../lib/drift-jobs"
import { parseBackupService } from "../lib/backup-service"
import { NavFoldGroup, useFoldedGroups, useHoverPill } from "./SidebarNavigation"
import { NAV_PLAN_FEATURES, NavPlanBadge } from "./NavPlanBadge"
import { OibNavigation, isOibPath, OIB_CHILDREN } from "./OibNavigation"
import { FrameworkNavigation } from "./FrameworkNavigation"
import { CisBenchmarksNavigation } from "./CisBenchmarksNavigation"
import { useServicePages } from "./ServicesNavigation"

interface NavItem {
  name: UiKey
  href: string
  /** One-line job of the screen, shown as the link title where names alone blur together. */
  hint?: UiKey
  icon: ComponentType<{ className?: string }>
}

interface NavGroup {
  /** Saved with the folded state, so it never changes with the label. */
  id: string
  label: UiKey
  items: NavItem[]
}

const homeItems: NavItem[] = [
  { name: uiSource("common.dashboard"), href: "/portal/dashboard", icon: LayoutDashboard },
  { name: uiSource("common.tenants"), href: "/portal/tenants", icon: Building2 },
]

const navigationGroups: NavGroup[] = [
  { id: "Protect", label: uiSource("shell.protect"), items: [
    { name: uiSource("common.backupRestore"), href: "/portal/backup", icon: Database },
    { name: uiSource("common.appBackup"), href: "/portal/app-backup", icon: Package, hint: uiSource("shell.intuneAppsAndInstallerBackups") },
    { name: uiSource("common.driftDetection"), href: "/portal/drift", icon: GitCompare },
    { name: uiSource("common.copyToTenants"), href: "/portal/sync", icon: Copy, hint: uiSource("shell.copySettingsFromOneTenant") },
    { name: uiSource("common.alerts"), href: "/portal/alerts", icon: Siren, hint: uiSource("shell.teamsEmailAndWebhookAlerts") },
  ] },
  // OpenIntuneBaseline, CIS Benchmarks and Frameworks are rendered by their own components after these items.
  { id: "Baselines", label: uiSource("common.baselines"), items: [{ name: uiSource("common.settingsExplorer"), href: "/portal/settings-explorer", icon: BookOpen }] },
  { id: "Oversight", label: uiSource("shell.oversight"), items: [
    { name: uiSource("documentation.hub"), href: "/portal/documentation", icon: BookOpenText, hint: uiSource("documentation.description") },
    { name: uiSource("common.reports"), href: "/portal/reports", icon: FileText, hint: uiSource("shell.whatChangedSettingBySetting") },
    { name: uiSource("common.auditLog"), href: "/portal/audit", icon: Shield, hint: uiSource("shell.whatTenuvaultDidWhenAnd") },
    { name: uiSource("common.governance"), href: "/portal/governance", icon: ClipboardCheck, hint: uiSource("shell.postureAcceptedDeviationsAndStandards") },
    { name: uiSource("common.changes"), href: "/portal/changes", icon: GitPullRequest, hint: uiSource("shell.reviewedAndApprovedTenantWrites") },
    { name: uiSource("common.operations"), href: "/portal/operations", icon: Activity },
  ] },
]

/**
 * Whether the element's content is taller than the element. Watches the element and its children, so
 * expanding a section of the sidebar updates it.
 */
function useOverflowing(element: HTMLElement | null): boolean {
  const [overflowing, setOverflowing] = useState(false)
  useEffect(() => {
    if (!element) return
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 1)
    if (typeof ResizeObserver === "undefined") return measure()
    const resize = new ResizeObserver(measure)
    const watch = () => {
      resize.disconnect()
      resize.observe(element)
      for (const child of element.children) resize.observe(child)
      measure()
    }
    const children = new MutationObserver(watch)
    children.observe(element, { childList: true })
    watch()
    return () => {
      resize.disconnect()
      children.disconnect()
    }
  }, [element])
  return overflowing
}

const PIN_KEY = "tenuvault.sidebar.pins"
const MAX_PINS = 4
const footerPages = [
  { href: "/portal/settings", name: uiSource("common.settings"), icon: Settings },
  { href: "/portal/mcp", name: uiSource("common.localMcp"), icon: Unplug },
  { href: "/license", name: uiSource("common.license"), icon: KeyRound },
]
interface Page {
  id: string
  label: string
  link: ReactNode
  parent?: string
  pinnable?: boolean
}

export function sidebarLinkClass(active: boolean) {
  return cn("flex min-h-8 min-w-0 items-center gap-2.5 rounded-full px-2.5 py-1 text-sm font-medium",
    active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground")
}

function foldPageSearch(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i")
}

function readPins(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PIN_KEY) ?? "[]")
    if (Array.isArray(saved)) return [...new Set(saved.filter((id): id is string => typeof id === "string"))]
  } catch { /* Start without shortcuts. */ }
  return []
}

export function SidebarPages() {
  const ui = useUiText()
  const tenants = useTenants()
  const plan = useSelectedTenantPlan()
  const { status } = useLicense()
  const license = tenantLicense(status, useSelectedTenant().selectedTenant?.credentials?.tenantId)
  const recent = plan !== undefined && !allowsAuditLog(plan, license?.signedIn ? license.auditLog : status?.auditLog)
  const services = useServicePages(sidebarLinkClass)
  const { pathname, search, key } = useLocation()
  const serviceFilter = parseBackupService(new URLSearchParams(search).get("service"))
  const activeGroup = navigationGroups.find(group => group.items.some(item => pathname.startsWith(item.href)))?.id
    ?? (isOibPath(pathname) || /^\/portal\/(frameworks|baselines)(\/|$)/.test(pathname) ? "Baselines" : undefined)
  const [pins, setPins] = useState(readPins)
  const [query, setQuery] = useState("")
  const term = foldPageSearch(query).trim()
  const input = useRef<HTMLInputElement>(null)
  const hover = useHoverPill(key + term)
  const overflowing = useOverflowing(hover.nav)
  const focusPin = useRef<string | null>(null)

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k") return
      if (document.querySelector('[aria-modal="true"], [role="menu"], [role="dialog"]')) return
      event.preventDefault()
      input.current?.focus()
      input.current?.select()
    }
    window.addEventListener("keydown", shortcut)
    return () => window.removeEventListener("keydown", shortcut)
  }, [])
  useLayoutEffect(() => { setQuery("") }, [key])
  useLayoutEffect(() => {
    if (!hover.nav) return
    if (term) hover.nav.scrollTop = 0
    else hover.nav.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" })
  }, [term, key, hover.nav])
  useLayoutEffect(() => {
    if (!focusPin.current) return
    const button = [...(hover.nav?.querySelectorAll<HTMLButtonElement>("[data-pin]") ?? [])]
      .find(node => node.dataset.pin === focusPin.current && !node.closest("[inert]"))
    const target = button ?? input.current
    target?.focus()
    focusPin.current = null
  }, [pins, hover.nav])

  function standard(item: NavItem, parent?: string): Page {
    const { href, icon: Icon } = item
    const active = (pathname === href || pathname.startsWith(href + "/")) && (href !== "/portal/backup" || serviceFilter === "all")
    const activity = href === "/portal/audit" && recent
    const label = ui(activity ? "mcp.recentActivity" : item.name)
    return {
      id: href, label, parent, pinnable: !!parent && href !== "/portal/backup",
      link: <Link to={href} title={!activity && item.hint ? ui(item.hint) : label} aria-current={active ? "page" : undefined} data-nav-row="" className={sidebarLinkClass(active)}>
        <Icon className="size-[18px] shrink-0" />
        <span className="truncate">{label}</span>
        {href === "/portal/drift" && <DriftScanIndicator />}
        {!activity && NAV_PLAN_FEATURES[href] && <NavPlanBadge features={NAV_PLAN_FEATURES[href]!} className="ml-auto" />}
      </Link>,
    }
  }

  const home = homeItems.map(item => standard(item))
  if (tenants.length > 1) home.unshift(standard({ name: uiSource("common.allTenants"), href: "/portal/overview", icon: LayoutGrid }))
  const groups = navigationGroups.map(group => ({
    ...group, pages: group.items.map(item => standard(item, ui(group.label))),
  }))
  const nested = services.map(page => ({ ...page, pinnable: true, parent: ui("common.backupRestore") }))
  const cis = { id: CIS_BENCHMARKS_ROUTE, label: ui("common.cisBenchmarks"), parent: ui("common.baselines"), pinnable: true, link: <CisBenchmarksNavigation linkClass={sidebarLinkClass} /> }
  const pages = [...home, ...groups.flatMap(group => group.pages), ...nested, cis]
  const pinned = pins.flatMap(id => pages.filter(page => page.pinnable && page.id === id)).slice(0, MAX_PINS)
  const available = (page: Page) => !pinned.includes(page)
  const currentId = pathname === "/portal/backup" && serviceFilter !== "all" ? serviceFilter
    : pages.find(page => pathname.startsWith(page.id + "/"))?.id ?? pathname
  const destination = pinned.some(page => page.id === currentId) ? undefined : activeGroup
  const { isFolded, toggle } = useFoldedGroups(destination, currentId)
  const activeLabel = pages.find(page => page.id === currentId)?.label

  function row(page: Page) {
    const saved = !available(page)
    const action = saved ? ui("shell.unpinPage", { page: page.label }) : ui("shell.pinPage", { page: page.label })
    const full = !saved && pinned.length >= MAX_PINS
    function changePin() {
      if (full) { toast(ui("shell.pinLimit")); return }
      const next = pinned.filter(item => item !== page).map(item => item.id)
      if (!saved) next.push(page.id)
      focusPin.current = page.id
      setPins(next)
      try { localStorage.setItem(PIN_KEY, JSON.stringify(next)) } catch { /* Keep session pins. */ }
    }
    return <div key={page.id} className="tv-page">
      {term && page.parent && <div className="px-2.5 pt-1.5 text-xs text-muted-foreground">{page.parent}</div>}
      <div className="group/page flex items-center">
        {page.link}
        {page.pinnable && <button type="button" aria-label={action} data-pin={page.id} onClick={changePin}
          title={full ? ui("shell.pinLimit") : action}
          className={cn("flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-secondary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            saved ? "text-coral-600" : "text-muted-foreground", !saved && !term && "pointer-fine:opacity-0 group-hover/page:opacity-100 group-focus-within/page:opacity-100")}>
          <Star className={cn("size-4", saved && "fill-current")} aria-hidden="true" />
        </button>}
      </div>
    </div>
  }

  function renderPages() {
    if (term) {
      const baseline = (id: string, label: string, parent: string): Page => ({
        id, label, parent, link: <Link to={id} aria-current={pathname === id ? "page" : undefined} data-nav-row="" className={sidebarLinkClass(pathname === id)}>{label}</Link>,
      })
      const results = [...pages, ...footerPages.map(item => standard(item)),
        baseline(OIB_ROOT, ui("common.openintunebaseline"), ui("common.baselines")),
        ...OIB_CHILDREN.map(child => baseline(child.to, ui(child.name), ui("common.openintunebaseline"))),
        baseline("/portal/frameworks", ui("common.frameworks"), ui("common.baselines")),
        baseline("/portal/baselines", ui("common.myBaselines"), ui("common.frameworks")),
        ...navigationFrameworks().filter(f => !f.disabledReason).map(f => baseline("/portal/frameworks/" + f.id, uiKnown(f.name), ui("common.frameworks"))),
      ].filter(page => foldPageSearch(page.label).includes(term))
      return results.length ? <div className="tv-rows">{results.map(row)}</div>
        : <p role="status" className="p-3 text-sm text-muted-foreground">{ui("shell.noMatchingPages")}</p>
    }

    return <>
      <div className="tv-rows">{home.map(row)}</div>
      {pinned.length > 0 && <section aria-label={ui("shell.pinned")}>
        <h2 className="mt-2 px-2.5 pb-1 pt-2 text-xs font-semibold">{ui("shell.pinned")}</h2>
        <div className="tv-rows">{pinned.map(row)}</div>
      </section>}
      {groups.map(group => {
        const visible = group.pages.filter(available)
        if (!visible.length && group.id !== "Baselines") return null
        return <NavFoldGroup key={group.id} id={group.id} label={group.label} open={!isFolded(group.id)}
          holdsActive={destination === group.id} activeLabel={activeLabel}
          onToggle={() => toggle(group.id)}>
          {visible.map(page => <Fragment key={page.id}>
            {row(page)}
            {page.id === "/portal/backup" && nested.some(available) && <section aria-label={ui("settings.services")} className="tv-rows ml-4 border-l pl-1.5">
              {nested.filter(available).map(row)}
            </section>}
          </Fragment>)}
          {group.id === "Baselines" && <>
            <OibNavigation />
            {available(cis) && row(cis)}
            <FrameworkNavigation />
          </>}
        </NavFoldGroup>
      })}
    </>
  }

  return <>
    <label className="mx-3 mb-2 flex h-9 shrink-0 items-center gap-2 rounded-xl border px-2.5 text-sm text-muted-foreground focus-within:ring-2 focus-within:ring-ring">
      <Search className="size-4 shrink-0" aria-hidden="true" />
      <input ref={input} type="search" aria-label={ui("shell.findPage")} placeholder={ui("shell.findPage")}
        aria-keyshortcuts="Control+k Meta+k" value={query} onChange={event => setQuery(event.target.value)}
        className="min-w-0 flex-1 bg-transparent text-foreground outline-none"
        onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); setQuery(""); input.current?.blur() }
          if (event.key === "Enter" && term && !event.nativeEvent.isComposing) hover.nav?.querySelector("a")?.click()
        }} />
      {!query && <kbd aria-hidden="true" className="text-[11px]">{navigator.platform.includes("Mac") ? "⌘ K" : ui("shell.findPageShortcut")}</kbd>}
    </label>
    <nav ref={hover.navRef} aria-label={ui("shell.mainNavigation")} data-pills={hover.on ? "on" : undefined}
      className={cn("tv-nav relative min-h-0 flex-1 overflow-y-auto px-3 py-1", overflowing && "overscroll-contain")}>
      <span aria-hidden="true" className="tv-pill" />
      {renderPages()}
    </nav>
  </>
}
