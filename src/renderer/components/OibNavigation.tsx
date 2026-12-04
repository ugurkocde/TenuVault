import { useEffect, useState } from "react"
import { Link, NavLink, useLocation, useMatch } from "react-router-dom"
import { ChevronDown } from "lucide-react"
import { NavPlanBadge } from "./NavPlanBadge"
import { Fold } from "./SidebarNavigation"
import { OibMark } from "./oib/OibMark"
import { OIB_CUSTOMISE_ROUTE, OIB_ROOT, OIB_ROUTES } from "./oib/routes"

const MANAGE_ROOT = `${OIB_ROOT}/manage`

const CHILDREN = [
  { name: "Deploy", to: OIB_ROUTES.new },
  { name: "Manage", to: OIB_ROUTES.existing, holds: MANAGE_ROOT },
  { name: "Validate", to: OIB_ROUTES.validate },
  { name: "Customise", to: OIB_CUSTOMISE_ROUTE, badge: true },
] as const

/** True on the OpenIntuneBaseline overview and on every screen beneath it. */
export const isOibPath = (pathname: string) => pathname === OIB_ROOT || pathname.startsWith(`${OIB_ROOT}/`)

/**
 * OpenIntuneBaseline opens its overview and lists Deploy, Manage, Validate and Customise beneath it.
 * The chevron only folds the list away.
 */
export function OibNavigation() {
  const { pathname } = useLocation()
  const active = isOibPath(pathname)
  const [open, setOpen] = useState(active)
  useEffect(() => { if (active) setOpen(true) }, [active])
  // One filled entry at a time, like the rest of the sidebar: the overview itself, or the screen beneath it.
  const overview = useMatch({ path: OIB_ROOT, end: true }) !== null
  const tone = overview ? "bg-primary text-primary-foreground" : active ? "text-foreground hover:bg-secondary" : "text-muted-foreground hover:bg-secondary hover:text-foreground"
  const entry = (selected: boolean) => `flex min-h-8 flex-col justify-center rounded-full px-3 py-1.5 text-sm font-medium leading-5 ${selected ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground"}`
  return <div>
    <div data-nav-row="" className={`flex items-center rounded-full ${tone}`}>
      <Link to={OIB_ROOT} aria-current={overview ? "page" : undefined} className="flex min-h-8 min-w-0 flex-1 items-center gap-3 rounded-full py-1.5 pl-4 text-sm font-medium">
        <OibMark className="h-[18px] w-[18px]" /><span className="flex-1 truncate text-left">OpenIntuneBaseline</span>
        {/* The open page is inside the folded list: mark it the way a folded sidebar group is marked. */}
        {!open && active && !overview && <><span aria-hidden="true" className="size-1.5 rounded-full bg-coral-600" /><span className="sr-only">, holds the open page</span></>}
      </Link>
      <button type="button" aria-expanded={open} aria-controls="oib-navigation" aria-label={open ? "Collapse OpenIntuneBaseline list" : "Expand OpenIntuneBaseline list"} onClick={() => setOpen(!open)} className="mr-1 flex size-7 min-h-7 shrink-0 items-center justify-center rounded-full">
        <ChevronDown className={`h-4 w-4 motion-safe:transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
      </button>
    </div>
    <Fold id="oib-navigation" open={open}><div className="ml-6 mt-1 space-y-0.5 border-l border-gray-200 pl-2" aria-label="OpenIntuneBaseline screens">
      {CHILDREN.map(child => <NavLink key={child.name} to={child.to} data-nav-row="" className={({ isActive }) => entry(isActive || ("holds" in child && pathname.startsWith(child.holds)))}>
        <span className="flex items-center gap-2">{child.name}{"badge" in child && <NavPlanBadge features={["customBaselines"]} />}</span>
      </NavLink>)}
    </div></Fold>
  </div>
}
