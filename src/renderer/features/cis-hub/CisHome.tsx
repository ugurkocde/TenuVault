import { ArrowRight, Monitor } from "lucide-react"
import { uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import type { CisBenchmark, CisLevel } from "../../../shared/frameworks/cis-content"
import { benchmarkTitle } from "../../../shared/frameworks/cis-display"
import { sparklineSegments, trendChangeText, trendRate, type CisTrendPoint } from "../../../shared/frameworks/cis-trend"
import { rateText } from "../scores/cis-text"

// The trend is oldest first. A recommendation list can describe Levels that
// were never measured, even when another Level has a score in the same run.
export function hubRows(catalog: CisBenchmark[], trend: CisTrendPoint[]) {
  return catalog.flatMap(benchmark => benchmark.levels.map(level => {
    const points = trend.filter(point => point.benchmark === benchmark.id && point.version === benchmark.version &&
      point.levels.some(item => item.level === level && item.measured !== false && trendRate(item) !== null))
    const last = points.at(-1)
    const result = last?.levels.find(item => item.level === level)
    return { benchmark, level, points, last, result }
  }))
}

export function CisHome({ catalog, trend, disabled, full, open, assess, shownRun }: {
  catalog: CisBenchmark[]
  trend: CisTrendPoint[]
  shownRun?: string
  disabled: boolean
  full: boolean
  open: (id: string) => void
  assess: (benchmark: CisBenchmark, level: CisLevel) => void
}) {
  const ui = useUiText()
  const rows = hubRows(catalog, trend)
  const lead = rows.find(row => row.result && row.result.present < row.result.assessedSettings) ?? rows.find(row => row.last)
  const heading = (row: typeof rows[number]) => benchmarkTitle(row.benchmark.id, row.benchmark.name)
  const action = "inline-flex items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium disabled:opacity-50"
  return <>
    <section className="flex flex-wrap items-center justify-between gap-6 rounded-3xl bg-white p-7">
      <div>
        <p className="text-xs font-medium uppercase tracking-widest text-gray-600">{lead ? heading(lead) : ui("frameworks.newAssessment")}</p>
        <h2 className="my-2 text-2xl font-medium tracking-tight">{lead ? ui("frameworks.levelLevel", { level: lead.level }) : ui("frameworks.availableBenchmarks")}</h2>
        {lead?.last && <button className={action + " bg-primary text-primary-foreground"} disabled={disabled || lead.last.runId === shownRun} title={lead.last.runId === shownRun ? ui("frameworks.alreadyShown") : undefined} onClick={() => open(lead.last!.runId)}>
          {ui("frameworks.viewReadOnly")} <ArrowRight size={16} aria-hidden />
        </button>}
      </div>
      {lead?.result && <div className="min-w-[40%] border-l pl-6">
        <p className="text-sm text-gray-600">{ui(lead.result.basis === "recommendations" ? "common.levelLevelRecommendationPassRate" : "common.levelLevelSettingsPassRate", { level: lead.level })}</p>
        <p className="text-4xl font-light tabular-nums">{rateText(trendRate(lead.result))}</p>
        {lead.points.length > 1 && <div className="text-blue-700 [&_svg]:h-auto [&_svg]:w-full"><TrendSparkline points={lead.points} level={lead.level} /></div>}
        <p className="mt-2 text-sm text-gray-600">{uiKnown(trendChangeText(lead.result))}</p>
      </div>}
    </section>
    <section className="overflow-x-auto rounded-3xl bg-white p-6">
      <h2 className="mb-4 text-xl font-medium tracking-tight">{ui("frameworks.hubReadiness")}</h2>
      <table className="w-full text-left text-sm tabular-nums">
        <thead className="bg-gray-50 text-xs text-gray-600"><tr>
          {[ui("frameworks.benchmark"), ui("frameworks.hubRate"), ui("common.change"), ui("frameworks.hubLastRun"), ui("frameworks.hubAction")].map(label => <th className="p-3 font-medium" key={label}>{label}</th>)}
        </tr></thead>
        <tbody className="divide-y divide-gray-100">{rows.map(row => {
          const { benchmark, level, result, last } = row
          return <tr key={JSON.stringify([benchmark.id, benchmark.version, level])}>
            <th scope="row" className="p-3 font-medium"><div className="flex items-center gap-3">
              <Monitor className="hidden shrink-0 text-gray-500 xl:block" size={18} aria-hidden />
              <div>{heading(row)}<p className="text-xs font-normal text-gray-600">{benchmark.version} · {ui("frameworks.levelLevel", { level })}</p></div>
            </div></th>
            <td className="p-3">{result ? <>{rateText(trendRate(result))}<p className="text-xs text-gray-600">{ui(result.basis === "recommendations" ? "frameworks.recommendations" : "common.settings")}</p></> : ui("frameworks.hubNoRun")}</td>
            <td className="p-3">{result && uiKnown(trendChangeText(result))}</td>
            <td className="p-3">{last && new Date(last.assessedAt).toLocaleDateString(uiLocale())}</td>
            <td className="p-3">{last ? <button className="font-medium text-blue-700 hover:underline" disabled={disabled || last.runId === shownRun} title={last.runId === shownRun ? ui("frameworks.alreadyShown") : undefined} onClick={() => open(last.runId)}>{ui("frameworks.viewReadOnly")}</button>
              : <button className={action} disabled={disabled || full} onClick={() => assess(benchmark, level)}>{ui("frameworks.hubLoadRun")}</button>}</td>
          </tr>
        })}</tbody>
      </table>
    </section>
  </>
}

export function TrendSparkline({ points, level }: { points: CisTrendPoint[]; level: CisLevel }) {
  const ui = useUiText()
  const width = 120
  const height = 28
  const pad = 3
  const segments = sparklineSegments(points, level)
  const valid = segments.flat()
  if (!valid.length) return <span className="text-xs text-gray-500">{ui("common.notAvailable")}</span>
  const maxIndex = Math.max(points.length - 1, 1)
  const coordFor = (index: number) => {
    const value = trendRate(points[index]!.levels.find(entry => entry.level === level)!)!
    const x = pad + (index / maxIndex) * (width - pad * 2)
    const y = pad + (1 - value) * (height - pad * 2)
    return { x, y }
  }
  return <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ui("frameworks.passRateTrendSparkline")} className="inline-block align-middle">
    {segments.filter(segment => segment.length > 1).map((segment, segmentIndex) => <polyline key={segmentIndex} fill="none" stroke="currentColor" strokeWidth="1.5" points={segment.map(index => { const coord = coordFor(index); return `${coord.x},${coord.y}` }).join(" ")} />)}
    {valid.map(index => { const coord = coordFor(index); return <circle key={index} cx={coord.x} cy={coord.y} r="2" fill="currentColor" /> })}
  </svg>
}
