import { AuditLogLink } from "../shared/AuditLogLink"
import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { useMemo } from "react"
import { Link } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { Download } from "lucide-react"
import { BigValue, Chip, Tile, TileLabel } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import { Notice, saveText, useSaveNotice } from "../../components/oib/notices"
import { canUse } from "../../components/PlanGate"
import type { FeatureTabProps } from "../types"
import { formatDate, formatScore, loadSummary } from "../scores/api"
import { loadList } from "../hygiene/api"
import { listAdoptions, listCustomizations } from "../standards/api"
import { buildDeviations, summarizeGovernance } from "./model"
import { evidencePackJson, governanceExportName } from "../shared/governance-export"

const linkClass = "font-medium text-gray-900 underline underline-offset-2"

/**
 * Governance overview: are we compliant, where do we deviate on purpose, and what
 * needs attention first. It only reads what the other Governance screens already
 * show (saved comparisons, the latest hygiene scan, stored standards records), so
 * every figure names its source and age. Nothing here writes to the tenant; the
 * calls to action open the owning screen.
 */
export default function OverviewTab({ tenant, plan, allowed }: FeatureTabProps) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  const scores = useQuery({ queryKey: ["scores-summary", tenantId], queryFn: () => loadSummary(tenant), enabled: allowed })
  const hygiene = useQuery({ queryKey: ["hygiene", tenantId], queryFn: () => loadList(tenant), enabled: !!tenantId })
  const customizations = useQuery({ queryKey: ["customizations", tenantId], queryFn: () => listCustomizations(tenant), enabled: !!tenantId })
  const adoptions = useQuery({ queryKey: ["standards", "adoptions", tenantId], queryFn: () => listAdoptions(tenant), enabled: !!tenantId })
  const notice = useSaveNotice()

  const frameworks = scores.data?.frameworks ?? []
  const findings = hygiene.data?.findings ?? []
  const scans = hygiene.data?.scans ?? []
  const rules = hygiene.data?.rules ?? []
  const customizationRecords = customizations.data?.customizations ?? []
  const adoptionRecords = adoptions.data?.adoptions ?? []
  const deviations = useMemo(() => buildDeviations({ customizations: customizationRecords, findings, adoptions: adoptionRecords }), [customizationRecords, findings, adoptionRecords])
  const summary = useMemo(() => summarizeGovernance({ frameworks, findings, scans, customizations: customizationRecords, adoptions: adoptionRecords }), [frameworks, findings, scans, customizationRecords, adoptionRecords])
  const expired = deviations.filter((entry) => entry.expired)

  if (!allowed) return null
  const ruleName = (id: string) => rules.find((rule) => rule.id === id)?.name ?? id
  const exportPack = () => {
    const exportedAt = new Date().toISOString()
    const name = governanceExportName("evidence-pack", tenant.name, exportedAt)
    void notice.save(() => saveText(evidencePackJson({
      tenant: tenant.name,
      exportedAt,
      frameworks,
      findings,
      ruleName,
      adoptions: adoptionRecords.map((record) => record.state),
      customizations: customizationRecords,
      deviations,
      freshness: { scoresAssessedAt: summary.latestScore?.assessedAt ?? null, hygieneCollectedAt: summary.latestScanAt, standardsAssessedAt: summary.standardsAssessedAt },
    }), `${name}.json`))
  }
  const attention: Array<{ text: string; link: string; label: string }> = []
  if (expired.length) attention.push({ text: ui("governance.countAcceptedDeviationsHaveExpired", { count: expired.length }), link: "/portal/governance/deviations", label: ui("governance.openAcceptedDeviations") })
  if (summary.openDefinite) attention.push({ text: summary.latestScanAt
    ? ui("governance.countOpenDefiniteHygieneFindingsFrom", { count: summary.openDefinite, date: formatDate(summary.latestScanAt) })
    : ui("governance.countOpenDefiniteHygieneFindings", { count: summary.openDefinite }), link: "/portal/governance/hygiene", label: ui("governance.reviewFindings") })
  if (summary.deprecatedSettings.settings) attention.push({ text: ui("governance.countPoliciesContainDeprecatedSettings", { count: summary.deprecatedSettings.policies, details: [ui("common.countSettings", { count: summary.deprecatedSettings.settings }), ...(summary.deprecatedSettings.catalogCheckedAt ? [ui("governance.settingsCatalogCheckedDate", { date: formatDate(summary.deprecatedSettings.catalogCheckedAt) })] : [])].join(", ") }), link: "/portal/governance/hygiene?rule=deprecated-setting", label: ui("governance.reviewDeprecatedSettings") })
  if (summary.staleScores) attention.push({ text: ui("governance.countBaselineScoresAreStale", { count: summary.staleScores }), link: "/portal/governance/scores", label: ui("governance.openBaselineScores") })
  if (summary.pendingUpgrades) attention.push({ text: ui("governance.countStandardAdoptionsHaveAn", { count: summary.pendingUpgrades }), link: "/portal/governance/standards", label: ui("governance.openGoldenStandards") })
  if (summary.totalGaps) attention.push({ text: ui("governance.countCountedGapsAcrossSaved", { count: summary.totalGaps }), link: "/portal/governance/scores", label: ui("governance.seeTopGaps") })

  return (
    <div className="space-y-6">
      <section aria-label={ui("governance.whereGovernanceFits")} className="rounded-3xl bg-card p-6 text-sm text-gray-600 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <ul className="max-w-3xl space-y-1.5">
            <li><UiText id="governance.governanceAreWeCompliantWhere" components={{ span: <span className="font-medium text-gray-900" /> }} /></li>
            <li><UiText id="governance.changesWhatWillWeChange" components={{ a: <Link to="/portal/changes" className={linkClass} /> }} /></li>
            <li><UiText id="governance.auditLogWhatDidTenuvault" components={{ a: <AuditLogLink tenantId={tenantId} className={linkClass} /> }} /></li>
          </ul>
          <span className="inline-flex flex-col items-start gap-2">
            <Button type="button" size="sm" onClick={exportPack} disabled={notice.saving || scores.isLoading || hygiene.isLoading || customizations.isLoading || adoptions.isLoading || !!scores.error || !!hygiene.error || !!customizations.error || !!adoptions.error}>
              <Download className="h-4 w-4" aria-hidden="true" />
              {ui("governance.exportEvidencePack")}
            </Button>
            <Notice result={notice.result} onDismiss={notice.clear} />
          </span>
        </div>
      </section>

      {(scores.isLoading || hygiene.isLoading) && <div className="h-40 animate-pulse rounded-3xl bg-card" aria-hidden="true" />}
      {(scores.error ?? hygiene.error ?? customizations.error ?? adoptions.error) && <p role="alert" className="rounded-3xl bg-card p-6 text-sm text-red-700">{(scores.error ?? hygiene.error ?? customizations.error ?? adoptions.error) instanceof Error ? uiKnown((scores.error ?? hygiene.error ?? customizations.error ?? adoptions.error)!.message) : ui("governance.governanceEvidenceCouldNotBe")}{" "}{ui("governance.figuresBelowCoverOnlyThe")}</p>}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Tile>
          <TileLabel>{ui("governance.latestBaselineScore")}</TileLabel>
          <BigValue className="text-2xl">{summary.latestScore ? formatScore({ score: summary.latestScore.score, coverage: summary.latestScore.coverage }) : ui("common.notScored")}</BigValue>
          <p className="mt-2 text-sm text-gray-600">
            {summary.latestScore ? ui("governance.frameworkNameAssessedAssessedAt", { frameworkName: summary.latestScore.frameworkName, assessedAt: formatDate(summary.latestScore.assessedAt), gapCount: summary.latestScore.gapCount }) : ui("governance.noSavedComparisonYetScores")}
          </p>
          {summary.latestScore?.stale && <div className="mt-2"><Chip tone="warning">{ui("common.stale")}</Chip></div>}
          <p className="mt-3 text-sm"><Link to="/portal/governance/scores" className={linkClass}>{ui("governance.openBaselineScores")}</Link></p>
        </Tile>
        <Tile>
          <TileLabel>{ui("governance.openHygieneFindings")}</TileLabel>
          <BigValue>{hygiene.data ? summary.openDefinite + summary.openPossible : ui("common.unknown")}</BigValue>
          <p className="mt-2 text-sm text-gray-600">{summary.latestScanBackup
            ? ui("governance.openDefiniteDefiniteOpenPossible", { openDefinite: summary.openDefinite, openPossible: summary.openPossible, backup: summary.latestScanBackup, collectedAt: formatDate(summary.latestScanAt) })
            : ui("governance.openDefiniteDefiniteOpenPossiblePossible", { openDefinite: summary.openDefinite, openPossible: summary.openPossible })}</p>
          <p className="mt-3 text-sm"><Link to="/portal/governance/hygiene" className={linkClass}>{ui("governance.openConflictsAndHygiene")}</Link></p>
        </Tile>
        <Tile>
          <TileLabel>{ui("common.acceptedDeviations")}</TileLabel>
          <BigValue>{deviations.length}</BigValue>
          <p className="mt-2 text-sm text-gray-600">{ui("governance.customizationsReviewedFindingsAndStandard")}</p>
          {expired.length > 0 && <div className="mt-2"><Chip tone="danger">{ui("governance.expiredCountExpired", { expiredCount: expired.length })}</Chip></div>}
          <p className="mt-3 text-sm"><Link to="/portal/governance/deviations" className={linkClass}>{ui("governance.openAcceptedDeviations")}</Link></p>
        </Tile>
        <Tile>
          <TileLabel>{ui("governance.standards")}</TileLabel>
          <BigValue>{summary.standardDeviations ? ui("common.countDeviations", { count: summary.standardDeviations }) : adoptionRecords.length && summary.unassessedAdoptions === adoptionRecords.length ? ui("common.notAssessed") : adoptionRecords.length ? ui("governance.noDeviations") : ui("governance.noneAdopted")}</BigValue>
          <p className="mt-2 text-sm text-gray-600">
            {canUse(plan, "goldenStandards") ? summary.standardsAssessedAt
              ? ui("governance.adoptionsAdoptionSUpgradesUpgrade", { adoptions: adoptionRecords.length, upgrades: summary.pendingUpgrades, date: formatDate(summary.standardsAssessedAt) })
              : ui("governance.adoptionsAdoptionSUpgradesUpgradeS", { adoptions: adoptionRecords.length, upgrades: summary.pendingUpgrades }) : ui("governance.activeCustomizationsActiveCustomizationS", { activeCustomizations: summary.activeCustomizations })}
          </p>
          <p className="mt-3 text-sm"><Link to={canUse(plan, "goldenStandards") ? "/portal/governance/standards" : "/portal/governance/customizations"} className={linkClass}>{canUse(plan, "goldenStandards") ? ui("governance.openGoldenStandards") : ui("governance.openCustomizations")}</Link></p>
        </Tile>
      </div>

      <section aria-label={ui("governance.needsAttention")} className="space-y-3 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <h3 className="text-lg font-medium text-gray-900">{ui("governance.needsAttention")}</h3>
        {attention.length === 0 ? (
          <p className="text-sm text-gray-600"><UiText id="governance.nothingIsWaitingFromThe" components={{ a: <Link to="/portal/operations/health-review" className={linkClass} /> }} /></p>
        ) : (
          <ul className="space-y-2 text-sm text-gray-700">
            {attention.map((item) => <li key={item.text} className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="min-w-0 flex-1">{item.text}</span><Link to={item.link} className={linkClass}>{item.label}</Link></li>)}
          </ul>
        )}
        <p className="text-sm text-gray-600"><UiText id="governance.decisionsMadeHereReviewsCustomizations" components={{ a: <AuditLogLink tenantId={tenantId} className={linkClass} /> }} /></p>
      </section>
    </div>
  )
}
