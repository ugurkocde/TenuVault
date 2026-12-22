"use client"

import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useMemo, useState } from "react"
import { ExternalLink, Search } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { cn } from "~/lib/utils"
import { bridge } from "@desktop/lib/bridge"
import { COVERAGE_ROWS, COVERAGE_STATUS, type CoverageArea, type CoverageStatus } from "../../../shared/intune/coverage-catalog"

const AREAS: readonly CoverageArea[] = ["Endpoint security", "Devices", "Apps", "Tenant administration"] // i18n-ignore: catalog keys, shown through uiKnown
const STATUS_ORDER: readonly CoverageStatus[] = ["full", "partial", "reference", "none"]
const TONE: Record<CoverageStatus, string> = {
  full: "bg-green-50 text-green-800",
  partial: "bg-amber-50 text-amber-800",
  reference: "bg-sky-50 text-sky-800",
  none: "bg-gray-100 text-gray-600",
}
const DOCS = "https://docs.tenuvault.com/backups/admin-center-coverage/"

/** What TenuVault covers of the Intune admin center, feature by feature (see shared/intune/coverage-catalog). */
export function CoverageDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const ui = useUiText()
  const [area, setArea] = useState<CoverageArea | "all">("all")
  const [status, setStatus] = useState<CoverageStatus | "all">("all")
  const [query, setQuery] = useState("")
  const rows = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return COVERAGE_ROWS.filter((row) =>
      (area === "all" || row.area === area) &&
      (status === "all" || row.status === status) &&
      words.every((word) => `${row.feature} ${row.section} ${row.note} ${row.area} ${uiKnown(row.feature)} ${uiKnown(row.section)} ${uiKnown(row.note) ?? ""} ${uiKnown(row.area)}`.toLowerCase().includes(word)))
  }, [area, status, query])
  const chip = (active: boolean) => cn("rounded-full px-3 py-1 text-xs font-medium transition-colors", active ? "bg-primary text-primary-foreground" : "bg-gray-100 text-gray-700 hover:bg-gray-200")

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] max-w-5xl flex-col gap-4">
        <DialogHeader>
          <DialogTitle>{ui("coverageDialog.whatsCoveredInIntune")}</DialogTitle>
          <DialogDescription>
            {ui("coverageDialog.intuneAdminCenterFeaturesBy")}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="relative block">
            <span className="sr-only">{ui("coverageDialog.searchFeatures")}</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={ui("coverageDialog.searchForExampleLapsAdmx")}
              className="h-10 w-full rounded-full border border-gray-200 bg-white pl-9 pr-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            />
          </label>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={ui("coverageDialog.adminCenterArea")}>
            {(["all", ...AREAS] as const).map((entry) => (
              <button key={entry} type="button" aria-pressed={area === entry} className={chip(area === entry)} onClick={() => setArea(entry)}>
                {entry === "all" ? ui("coverageDialog.allAreas") : uiKnown(entry)}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={ui("common.coverage")}>
            {(["all", ...STATUS_ORDER] as const).map((entry) => (
              <button key={entry} type="button" aria-pressed={status === entry} className={chip(status === entry)} onClick={() => setStatus(entry)}
                title={entry === "all" ? undefined : uiKnown(COVERAGE_STATUS[entry].description)}>
                {entry === "all" ? ui("coverageDialog.anyCoverage") : uiKnown(COVERAGE_STATUS[entry].label)}
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-gray-200">
          {rows.length === 0 ? (
            <p className="p-6 text-sm text-gray-500">{ui("coverageDialog.noFeatureMatchesTryAnother")}</p>
          ) : (
            <table className="w-full table-fixed border-collapse text-left text-sm">
              <thead className="sticky top-0 bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                <tr>
                  <th scope="col" className="w-[36%] px-4 py-2 font-medium">{ui("coverageDialog.feature")}</th>
                  <th scope="col" className="w-[23%] px-4 py-2 font-medium">{ui("common.coverage")}</th>
                  <th scope="col" className="px-4 py-2 font-medium">{ui("coverageDialog.whyAndWhatIsLeft")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((row) => (
                  <tr key={`${row.area}/${row.feature}`} className="align-top">
                    <td className="px-4 py-3">
                      <span className="block text-gray-900">{uiKnown(row.feature)}</span>
                      <span className="block text-xs text-gray-500">{uiKnown(row.area)} &gt; {uiKnown(row.section)}</span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={cn("inline-block whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium", TONE[row.status])}>{uiKnown(COVERAGE_STATUS[row.status].label)}</span>
                    </td>
                    <td className="px-4 py-3 text-gray-700">{uiKnown(row.note) || ui("coverageDialog.nothingIsLeftOut")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <p className="text-xs text-gray-500">
          {ui("coverageDialog.shownOfTotalFeaturesShown", { shown: rows.length, total: COVERAGE_ROWS.length })}{" "}
          <a href={DOCS} onClick={(event) => { event.preventDefault(); void bridge.app.openExternal(DOCS) }} className="inline-flex items-center gap-1 text-blue-800 underline">
            {ui("coverageDialog.openInTheDocs")} <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </p>
      </DialogContent>
    </Dialog>
  )
}
