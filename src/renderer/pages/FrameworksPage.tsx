import { UiText, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { lazy, Suspense, useEffect, useState } from "react"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { ArrowRight } from "lucide-react"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { cn } from "~/lib/utils"
import { frameworkFeature, frameworks as catalog, type Framework } from "../../shared/frameworks/catalog"
import { CIS_BENCHMARKS_ID, internalKitImportEnabled, searchEffectiveFrameworks } from "../../shared/frameworks/cis-internal"
import { CIS_OPEN_PARAMS } from "../../shared/frameworks/cis-run"
import { useInternalCisBenchmarks } from "../lib/internal-cis"
import { SearchInput } from "../components/FilterControls"

import { FrameworkDetail } from "../features/cis-hub/FrameworkDetail"
const NativeFrameworkPage = lazy(() => import('./NativeFrameworkPage'))
export default function FrameworksPage() {
  const ui = useUiText()
  // The internal CIS claim only adds Build Kit import; CIS Benchmarks itself follows the tenant's plan.
  const internalCis = useInternalCisBenchmarks()
  const { frameworkId } = useParams()
  const { selectedTenant, setSelectedTenantId } = useSelectedTenant()
  const tenants = useTenants()
  // Links from comparison notifications name the tenant the comparison ran for.
  const [params, setParams] = useSearchParams()
  const requestedTenant = params.get("tenant")?.toLowerCase()
  useEffect(() => {
    if (!requestedTenant || (!tenants.length && requestedTenant !== selectedTenant?.credentials?.tenantId.toLowerCase())) return
    const match = selectedTenant?.credentials?.tenantId.toLowerCase() === requestedTenant ? selectedTenant : tenants.find(t => t.credentials?.tenantId.toLowerCase() === requestedTenant)
    if (match && match.id !== selectedTenant?.id) {
      setSelectedTenantId(match.id)
      if (frameworkId === CIS_BENCHMARKS_ID) return
    }
    // A saved run named next to the tenant stays for that tenant's CIS page, which reads it once its
    // workspace is open; without the tenant it has nothing to open.
    setParams(old => {
      const next = new URLSearchParams(old)
      next.delete("tenant")
      if (!match) for (const key of CIS_OPEN_PARAMS) next.delete(key)
      else if (frameworkId === CIS_BENCHMARKS_ID && !next.has("run") && !next.has("savedRun") && (!next.has("view") || next.get("view") === "results")) next.set("latest", "1")
      return next
    }, { replace: true })
  }, [requestedTenant, tenants, selectedTenant?.id, frameworkId])
  const [query, setQuery] = useState("")
  const framework = catalog.find(f => f.id === frameworkId)
  if (frameworkId && !framework) return <div className="p-8"><h1 className="text-2xl font-semibold">{ui("frameworks.frameworkNotFound")}</h1><Link className="mt-4 inline-block text-blue-700" to="/portal/frameworks">{ui("frameworks.browseFrameworks")}</Link></div>
  if (framework?.disabledReason) return <div className="mx-auto max-w-6xl p-6 lg:p-8">
    <Link to="/portal/frameworks" className="text-sm text-blue-700 hover:underline">{ui("common.frameworks")}</Link>
    <h1 className="mt-4 text-3xl font-semibold tracking-tight text-gray-950">{uiKnown(framework.name)}</h1>
    <p role="status" className="mt-5 rounded-3xl bg-secondary px-6 py-5 text-sm text-foreground"><strong className="block">{ui("common.comingSoon")}</strong>{uiKnown(framework.disabledReason)}</p>
  </div>
  if (framework?.nativeId) return <Suspense fallback={<p role="status" className="p-8">{ui("frameworks.loadingFramework")}</p>}><NativeFrameworkPage key={`${framework.id}:${selectedTenant?.credentials?.tenantId ?? "none"}`} framework={framework} /></Suspense>
  // Consume tenant links before opening the workspace, even when this hub is already mounted.
  if (frameworkId === CIS_BENCHMARKS_ID && requestedTenant && (tenants.length || selectedTenant?.credentials)) return <p role="status">{ui("frameworks.loadingSavedAssessments")}</p>
  if (framework) return <FrameworkDetail key={`${framework.id}:${selectedTenant?.credentials?.tenantId ?? "none"}`} framework={framework} standalone={framework.id === CIS_BENCHMARKS_ID} kitImport={internalKitImportEnabled(internalCis)} />
  const matches = searchEffectiveFrameworks(catalog, query)
  return <div className="mx-auto max-w-6xl p-6 lg:p-8">
    <div className="mb-8">
      <p className="mb-3 text-xs font-medium text-gray-500">{ui("frameworks.baselinesGapAnalysis")}</p>
      <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.frameworks")}</h1>
      <p className="mt-3 max-w-2xl text-lg text-gray-500">{ui("frameworks.compareSelectedIntuneSettingsWith")}</p>
    </div>
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-gray-500">{ui("frameworks.catalogCountFrameworksOneAssessment", { catalogCount: catalog.length })}</p>
      <SearchInput label={ui("frameworks.searchFrameworkCatalog")} value={query} onChange={setQuery} placeholder={ui("frameworks.searchNamePublisherOrType")} />
    </div>
    {([
      [uiSource("frameworks.frameworkComparisons"), uiSource("frameworks.readOnlyComparisonsWithIndependent"), matches.filter(f => f.nativeId && !f.disabledReason)],
      [uiSource("frameworks.baselinesAndPolicyPacks"), uiSource("frameworks.compareAPolicyPackWith"), matches.filter(f => !f.nativeId && !f.disabledReason)],
      [uiSource("common.comingSoon"), "", matches.filter(f => f.disabledReason)],
    ] as const).map(([title, hint, items], index) => items.length > 0 && <section key={index} className="mb-8" aria-labelledby={`catalog-${index}`}>
      <h2 id={`catalog-${index}`} className="text-lg font-medium tracking-tight text-gray-900">{ui(title)}</h2>
      {hint && <p className="mt-1 text-sm text-gray-500">{ui(hint)}</p>}
      <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{items.map(f => <FrameworkCatalogItem key={f.id} framework={f} />)}</div>
    </section>)}
    {!matches.length && <p role="status" className="rounded-3xl bg-white p-8 text-center text-gray-500">{ui("frameworks.noFrameworksMatchQuery", { query })}</p>}
    <p className="mt-5 text-sm text-gray-500"><UiText id="frameworks.coverageIsShownPerFramework" components={{ a: <Link to="/portal/oib" className="text-blue-700 underline" /> }} /></p>
  </div>
}

/** Publisher initials stand in for logos: publisher marks are not bundled and imply no endorsement. */
const PUBLISHER_MONOGRAMS: Record<string, string> = {
  "SkipToTheEndpoint": "OIB", "Microsoft": "MS", "Center for Internet Security": "CIS", "NIST": "NIST", "DISA": "DISA", // i18n-ignore: publisher keys and initials
  "Australian Signals Directorate": "ASD", "BSI": "BSI", "International Organization for Standardization / IEC": "ISO", // i18n-ignore: publisher keys and initials
  "AICPA": "AICPA", "UK Ministry of Defence": "MOD", "NCSC": "NCSC", "UK National Cyber Security Centre": "NCSC", "Your organization": "You", // i18n-ignore: publisher keys and initials
}

function FrameworkCatalogItem({ framework: f }: { framework: Framework }) {
  const ui = useUiText()
  const monogram = PUBLISHER_MONOGRAMS[f.publisher] ?? f.publisher.slice(0, 3).toUpperCase()
  const content = <>
    <div className="flex items-start justify-between gap-3">
      <span className={cn("flex h-11 min-w-11 items-center justify-center rounded-2xl px-2.5 text-xs font-semibold tracking-wide", f.disabledReason ? "bg-secondary text-muted-foreground" : "bg-blue-50 text-blue-700")} aria-hidden="true">{monogram}</span>
      {f.disabledReason
        ? <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground">{ui("common.comingSoon")}</span>
        : <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground transition-colors group-hover:bg-primary group-hover:text-primary-foreground" aria-hidden="true"><ArrowRight className="h-4 w-4" /></span>}
    </div>
    <h3 className="mt-4 text-base font-medium text-gray-900">{uiKnown(f.name)}</h3>
    <p className="mt-0.5 text-xs text-gray-500">{uiKnown(f.publisher)}</p>
    <p className="mt-3 flex-1 text-sm text-gray-600">{uiKnown(f.description)}</p>
    <p className="mt-4 text-xs text-gray-500">{f.disabledReason ? uiKnown(f.kind) : f.nativeId ? frameworkFeature(f.id) ? ui("frameworks.regulatoryPlan") : ui("frameworks.communityPdfCsvAndJson") : f.id === "ncsc-dsg" ? ui("frameworks.windowsPackIncludedPdfCsv") : f.id === CIS_BENCHMARKS_ID ? ui("frameworks.proAndMspDeliveredBenchmark") : ui("frameworks.bringYourReviewedPolicyMappings")}</p>
  </>
  const shell = "flex h-full flex-col rounded-3xl bg-white p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
  return f.disabledReason
    ? <div aria-disabled="true" title={uiKnown(f.disabledReason)} className={cn(shell, "cursor-not-allowed opacity-70")}>{content}</div>
    : <Link to={`/portal/frameworks/${f.id}`} className={cn(shell, "group border border-transparent transition-[border-color,box-shadow] hover:border-gray-200 hover:shadow-[0_6px_20px_-8px_rgba(22,21,20,0.25)]")}>{content}</Link>
}
