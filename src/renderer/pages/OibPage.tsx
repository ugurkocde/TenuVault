import { UiText, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "../components/TenantPrompt"
import { NoticeCard } from "../components/NoticeCard"
import { useEffect, useState } from "react"
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom"
import { ArrowLeft, ExternalLink, PencilRuler, RotateCcw } from "lucide-react"
import { cn } from "~/lib/utils"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { OIB_PLATFORMS, OIB_REPO, type OibPlatform, type OibSelection, type OibVersions } from "../../shared/oib/types"
import { defaultSelection, platformStatus, selectionLabel } from "../../shared/oib/versions"
import { GatedButton } from "../components/PlanGate"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { NavPlanBadge } from "../components/NavPlanBadge"
import { customizeOib } from "../features/custom-baselines/api"
import { ExistingDeployment } from "../components/oib/ExistingDeployment"
import { ManageAssignments } from "../components/oib/ManageAssignments"
import { OibApprovals } from "../components/oib/approvals"
import { NewDeployment } from "../components/oib/NewDeployment"
import { PolicyValidation } from "../components/oib/PolicyValidation"
import { OibOverview } from "../components/oib/OibOverview"
import { OIB_CUSTOMISE_ROUTE, OIB_ROOT, OIB_ROUTES } from "../components/oib/routes"
import { mainNotes, selectionsLabel, VersionsContext, VersionsPanel } from "../components/oib/Versions"
import { button, card, errorText, oibRequest, useOibTenant, useTask, Status, type Selections } from "../components/oib/common"

// The workflows beneath the overview, in sidebar order.
const PAGES = [
  { id: "deploy", to: OIB_ROUTES.new },
  { id: "manage", to: OIB_ROUTES.existing },
  { id: "validate", to: OIB_ROUTES.validate },
  { id: "customise", to: OIB_CUSTOMISE_ROUTE },
] as const

type Page = (typeof PAGES)[number]["id"]

const MANAGE_TABS = [
  { id: "existing", label: uiSource("oib.existingDeployment2"), to: OIB_ROUTES.existing },
  { id: "assignments", label: uiSource("common.assignments"), to: OIB_ROUTES.assign },
] as const

type ManageTab = (typeof MANAGE_TABS)[number]["id"]

// The versions chosen on this page, kept while the app runs so moving between workflows keeps them.
let chosen: Partial<Selections> = {}
// Whether beta prereleases are offered by default, kept across workflows like the choices.
let chosenPrerelease = false

export default function OibPage() {
  const ui = useUiText()
  const { flow, tab } = useParams()
  const [search, setSearch] = useSearchParams()
  const { tenant } = useOibTenant()
  const [versions, setVersions] = useState<OibVersions | null>(null)
  const [overrides, setOverrides] = useState<Partial<Selections>>(chosen)
  const [allowPrerelease, setAllowPrereleaseState] = useState(chosenPrerelease)
  const setAllowPrerelease = (value: boolean) => { chosenPrerelease = value; setAllowPrereleaseState(value) }
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState("")
  const [checking, setChecking] = useState(false)
  const loadVersions = (retry = false) => {
    setError(""); setChecking(true)
    void oibRequest<OibVersions>({ action: "oib-versions", retry }).then(setVersions).catch((e: unknown) => setError(errorText(e, ui("oib.githubCouldNotBeReached")))).finally(() => setChecking(false))
  }
  useEffect(() => loadVersions(), [])
  const page = PAGES.find(p => p.id === flow)?.id as Page | undefined
  // Deploy, Manage and Validate start with their own version step, so the overview and Customise are where versions are picked.
  const workflow = page === "deploy" || page === "manage" || page === "validate"
  const manageTab: ManageTab = tab === "assignments" ? "assignments" : "existing"
  // A remembered release counts only while it is still offered; a main choice follows main as it moves.
  const resolve = (v: OibVersions, platform: OibPlatform, selection?: OibSelection): OibSelection => {
    if (selection && !selection.tag) return { commit: v.main.commit }
    if (selection && v.releases.some(r => r.platform === platform && r.tag === selection.tag && r.commit === selection.commit)) return selection
    return defaultSelection(v, platform, allowPrerelease)
  }
  const update = search.get("update")
  const updatePlatform = versions && page === "manage" && manageTab === "existing" && update &&
    Object.hasOwn(OIB_PLATFORMS, update) && platformStatus(versions, update as OibPlatform) === "available" ? update as OibPlatform : undefined
  const selections = versions ? Object.fromEntries((Object.keys(OIB_PLATFORMS) as OibPlatform[]).map(p => [p, updatePlatform === p ? defaultSelection(versions, p) : resolve(versions, p, overrides[p])])) as Selections : null
  // Only choices that differ from the default are kept, so a platform left alone follows new releases.
  // chosenPrerelease (not state) so a toggle applied with Done counts immediately.
  const choose = (value: Partial<Selections>) => {
    const next = Object.fromEntries(Object.entries(value).filter(([p, s]) => versions && JSON.stringify(s) !== JSON.stringify(defaultSelection(versions, p as OibPlatform, chosenPrerelease)))) as Partial<Selections>
    chosen = next; setOverrides(next)
  }
  const notes = versions && selections ? mainNotes(versions, selections) : null
  const retryButton = (label = ui("common.retry")) => <button type="button" className="underline disabled:cursor-wait disabled:opacity-60" disabled={checking} aria-busy={checking} onClick={() => loadVersions(true)}>{checking ? ui("oib.retrying") : label}</button>

  // Unknown screens and tabs go to the nearest known one instead of showing the wrong page.
  const redirect = flow && !page ? OIB_ROOT
    : page === "manage" && tab !== "existing" && tab !== "assignments" ? OIB_ROUTES.existing
    : page && page !== "manage" && tab ? PAGES.find(p => p.id === page)!.to
    : null
  if (redirect) return <Navigate to={redirect} replace />

  return <div className="mx-auto max-w-6xl p-6 lg:p-8">
    <div className="mb-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-4xl font-medium tracking-tight text-gray-900 text-balance leading-tight">{ui("common.openintunebaseline")}</h1>
          <p className="mt-3 max-w-2xl text-sm text-gray-500 text-pretty">{tenant ? ui("oib.deployCompareValidateAndAssignThe", { tenant: tenant.name }) : ui("oib.deployCompareValidateAndAssign")}</p>
        </div>
        <a href={`https://github.com/${OIB_REPO}`} target="_blank" rel="noreferrer" className={button}>{ui("common.source")} <ExternalLink className="h-4 w-4" aria-hidden="true" /></a>
      </div>
      <div className="mt-3 text-xs text-gray-500">
        {selections ? <p>
          {ui("oib.versionsSelections", { selections: selectionsLabel(selections) })}{" "}
          {workflow ? ui("oib.changeThemInTheFirst") : !picking && <button type="button" className="underline" onClick={() => setPicking(true)}>{ui("oib.changeVersions")}</button>}
        </p> : error ? !workflow && <p role="alert" className="text-red-800 text-pretty">{error} {retryButton()}</p> : <p role="status">{ui("oib.checkingTheOpenintunebaselineReleases")}</p>}
        {/* Retrying inside a workflow could change the versions and restart it, so only the overview and Customise offer it. */}
        {versions?.warning && <NoticeCard className="mt-2" summary={uiKnown(versions.warning)} tone="warning" action={!workflow && retryButton()} />}
        {/* Workflows show these notes for their platforms next to Change versions. */}
        {!workflow && notes?.info && <p className="mt-2 text-pretty">{notes.info}</p>}
        {!workflow && notes?.warning && <NoticeCard className="mt-2" tone="warning" summary={ui("oib.testTheSelectedBaselineVersions")} details={notes.warning} />}
        <p className="mt-2 text-pretty"><UiText id="oib.contentSkiptotheendpointAndContributorsGpl" components={{ a: <a href={`https://github.com/${OIB_REPO}/blob/main/LICENSE`} target="_blank" rel="noreferrer" className="underline" /> }} /></p>
      </div>
      {picking && !workflow && versions && selections && <VersionsPanel className="mt-4 rounded-3xl border-0 p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]" versions={versions} selections={selections} allowPrerelease={allowPrerelease} onAllowPrereleaseChange={setAllowPrerelease} onCancel={() => setPicking(false)} onDone={value => { choose(value); setPicking(false) }} />}
    </div>
    {!tenant && <TenantPrompt />}
    {tenant && !page && <>
      <div className="mb-6 empty:hidden"><OibApprovals tenantId={tenant.tenantId} /></div>
      <OibOverview key={tenant.tenantId} tenant={tenant} versions={versions} checkingVersions={checking} onRefreshVersions={() => loadVersions(true)} />
    </>}
    {tenant && page && <>
      <Link to={OIB_ROOT} className="mb-4 inline-flex items-center gap-1 text-sm text-blue-700 hover:underline"><ArrowLeft className="h-4 w-4" aria-hidden="true" />{ui("oib.openintunebaselineOverview")}</Link>
      <div className="mb-4 empty:hidden"><OibApprovals tenantId={tenant.tenantId} /></div>
      {page === "manage" && <nav aria-label={ui("oib.manageSections")} className="mb-5 flex flex-wrap gap-2">
        {MANAGE_TABS.map(t => <Link key={t.id} to={t.to} aria-current={t.id === manageTab ? "page" : undefined} className={cn("flex h-10 items-center rounded-full px-4 text-sm font-medium transition-colors", t.id === manageTab ? "bg-primary text-primary-foreground" : "bg-card text-gray-700 hover:bg-secondary")}>{ui(t.label)}</Link>)}
      </nav>}
      {page === "customise" ? <CustomizeCard selections={selections} versions={versions} />
        : !selections ? error
        ? <section className={card} aria-labelledby="versions-error"><h2 id="versions-error" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">{ui("oib.theOpenintunebaselineVersionsCouldNot")}</h2>
          <NoticeCard className="mt-3" tone="error" summary={ui("oib.openintunebaselineVersionsCouldNotBe")} details={error} />
          <p className="mt-3 text-sm text-gray-600 text-pretty">{ui("oib.theWorkflowNeedsTheList")}</p>
          <button type="button" className={`${button} mt-5`} disabled={checking} aria-busy={checking} onClick={() => loadVersions(true)}><RotateCcw className={checking ? "h-4 w-4 animate-spin" : "h-4 w-4"} aria-hidden="true" />{checking ? ui("oib.retrying") : ui("common.retry")}</button>
        </section>
        : <p role="status" className="text-sm text-gray-500 text-pretty">{ui("oib.checkingTheOpenintunebaselineReleases")}</p>
        : <VersionsContext.Provider value={{ versions: versions!, selections, choose, allowPrerelease, setAllowPrerelease }}>
          <div key={`${tenant.tenantId}:${JSON.stringify(selections)}`}>
            {page === "deploy" && <NewDeployment selections={selections} />}
            {page === "manage" && manageTab === "existing" && <ExistingDeployment key={updatePlatform ?? "compare"} selections={selections} updatePlatform={updatePlatform} onLeaveUpdate={() => setSearch({}, { replace: true })} />}
            {page === "manage" && manageTab === "assignments" && <ManageAssignments selections={selections} />}
            {page === "validate" && <PolicyValidation selections={selections} />}
          </div>
        </VersionsContext.Provider>}
    </>}
  </div>
}

/** Customize an editable baseline from the version selected for a platform (Pro and MSP), after the admin names it. */
export function CustomizeCard({ selections, versions }: { selections: Selections | null; versions: OibVersions | null }) {
  const ui = useUiText()
  const { selectedTenant } = useSelectedTenant()
  const { plan } = useOibTenant()
  const navigate = useNavigate()
  const task = useTask()
  const [platform, setPlatform] = useState<OibPlatform>("windows")
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState("")
  const selection = selections?.[platform]
  const create = () => void task.run(ui("oib.creatingYourBaseline"), async () => {
    const { baseline } = await customizeOib(selectedTenant!, platform, selection!.commit, name.trim(), selection!.tag)
    setNaming(false)
    navigate(`/portal/baselines/${baseline.id}`)
  })
  return <section className={`${card} mt-6`} aria-labelledby="customize-title">
    <div className="flex flex-wrap items-center gap-3">
      <span className="flex size-10 items-center justify-center rounded-full bg-secondary text-foreground" aria-hidden="true"><PencilRuler className="h-[18px] w-[18px]" /></span>
      <h2 id="customize-title" className="text-lg font-medium text-balance tracking-tight leading-tight">{ui("oib.yourOwnBaseline")}</h2>
    </div>
    <p className="mt-2 text-sm text-gray-600 text-pretty"><UiText id="oib.customizeStoresTheSupportedSettings" components={{ a: <Link to="/portal/baselines" className="text-blue-700 hover:underline" /> }} /></p>
    <div className="mt-4 flex flex-wrap items-center gap-3">
      <label className="text-sm text-gray-700">{ui("common.platform")}
        <select value={platform} disabled={!!task.busy} onChange={e => setPlatform(e.target.value as OibPlatform)} className="ml-2 h-10 rounded-full border border-gray-300 bg-white px-4 text-sm">
          {(Object.keys(OIB_PLATFORMS) as OibPlatform[]).map(p => <option key={p} value={p} disabled={versions ? platformStatus(versions, p) === "in-development" : false}>{versions && platformStatus(versions, p) === "in-development" ? ui("common.platformInDevelopment", { platform: OIB_PLATFORMS[p].label }) : OIB_PLATFORMS[p].label}</option>)}
        </select>
      </label>
      {selection && <span className="text-sm text-gray-600">{ui("oib.versionSelection", { selection: selectionLabel(selection) })}</span>}
      <GatedButton feature="customBaselines" plan={plan} variant="outline" className="h-10 rounded-full" disabled={!!task.busy || !selectedTenant || !selection} title={ui("oib.createYourOrganizationsOwnEditable")} onClick={() => {
        task.setError("")
        setName(`My OpenIntuneBaseline ${OIB_PLATFORMS[platform].label} ${selectionLabel(selection!)}`) // i18n-ignore: suggested baseline name, stored as data
        setNaming(true)
      }}>{ui("oib.customize")}</GatedButton>
      <Link to="/portal/baselines" className={button}>{ui("common.myBaselines")}<NavPlanBadge features={["customBaselines"]} /></Link>
    </div>
    {!naming && <Status busy={task.busy} error={task.error} />}
    <Dialog open={naming} onOpenChange={open => { if (!open && !task.busy) setNaming(false) }}>
      <DialogContent>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); create() }}>
          <DialogHeader>
            <DialogTitle>{ui("oib.nameYourBaseline")}</DialogTitle>
            <DialogDescription>{ui("oib.tenuvaultStoresTheSettingsCatalog", { platform: OIB_PLATFORMS[platform].label, version: selection ? selectionLabel(selection) : "" })}</DialogDescription>
          </DialogHeader>
          <label className="block text-sm text-gray-700">{ui("common.name")}
            <input autoFocus value={name} maxLength={200} disabled={!!task.busy} onChange={event => setName(event.target.value)} className="mt-1 h-10 w-full rounded-full border border-gray-300 bg-white px-4 text-sm" />
          </label>
          <Status busy={task.busy} error={task.error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={!!task.busy} onClick={() => setNaming(false)}>{ui("common.cancel")}</Button>
            <Button type="submit" disabled={!!task.busy || !name.trim()}>{ui("oib.createBaseline")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </section>
}
