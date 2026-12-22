import { known, say } from '../localize'
import { percentText } from '../pdf/blocks'
import { coverageSourceLabel, levelCheckCounts, ratePercent, type CisHeadline, type CisLevelReadiness } from '../frameworks/cis-readiness'
import { findingRemediation, recommendationRemediation } from '../frameworks/cis-certification'
import type { RecommendationResult } from '../frameworks/cis-recommendations'
import type { ManualItemView } from '../frameworks/cis-manual'
import type { Finding } from '../frameworks/policies'

/**
 * The sentences of the CIS readiness PDF in the language of the interface. Exports and stored records
 * use the English functions of cis-readiness.ts and cis-certification.ts; in English both read the
 * same, which test/compliance-pdf-language.test.ts checks. CIS statements and notices are not here:
 * they always print in English.
 */

/** A pass or coverage rate with its unit, or Not available. */
export function rateText(rate: number | null): string {
  const value = ratePercent(rate)
  return value === null ? say("Not available") : percentText(value)
}

export const headlineText = (basis: CisHeadline['basis']): string =>
  basis === 'recommendations' ? say("Recommendation pass rate") : say("Settings pass rate")

export const levelHeadlineText = (level: number, basis: CisHeadline['basis']): string =>
  basis === 'recommendations' ? say("Level {{level}} recommendation pass rate", { level }) : say("Level {{level}} settings pass rate", { level })

/** exclusionsText for the PDF. */
export function exclusionsLine(head: Pick<CisHeadline, 'basis' | 'rate' | 'adjusted' | 'exclusions'>): string | null {
  if (head.adjusted === null || !head.exclusions) return null
  const count = head.exclusions
  if (head.basis === 'recommendations' && head.adjusted === head.rate) {
    return count === 1 ? say("{{count}} exclusion, no recommendation fully excluded", { count }) : say("{{count}} exclusions, no recommendation fully excluded", { count })
  }
  const rate = rateText(head.adjusted)
  return count === 1 ? say("{{rate}} with {{count}} exclusion", { rate, count }) : say("{{rate}} with {{count}} exclusions", { rate, count })
}

/** unassignedText for the PDF. */
export function unassignedLine(level: Pick<CisLevelReadiness, 'present' | 'presentInUnassigned'>): string | null {
  if (level.presentInUnassigned === null) return null
  const values = { unassigned: level.presentInUnassigned, count: level.present }
  return level.present === 1
    ? say("{{unassigned}} of {{count}} present setting is in unassigned policies. CIS checks configuration; Governance scores count assigned policies only.", values)
    : say("{{unassigned}} of {{count}} present settings are in unassigned policies. CIS checks configuration; Governance scores count assigned policies only.", values)
}

/** levelCheckSummary for the PDF. */
export function levelCheckLine(level: Parameters<typeof levelCheckCounts>[0] & Pick<CisLevelReadiness, 'level'>, product: string): string {
  const { checked, manual, total } = levelCheckCounts(level)
  const values = { level: level.level, product }
  if (total === null) {
    const start = !checked ? say("Level {{level}}: {{product}} compares the settings of this pack automatically.", values)
      : checked === 1 ? say("Level {{level}}: {{product}} checks {{count}} recommendation of this pack automatically.", { ...values, count: checked })
        : say("Level {{level}}: {{product}} checks {{count}} recommendations of this pack automatically.", { ...values, count: checked })
    const rest = !manual ? say("Recommendations outside the pack, including manual ones, need a manual check.")
      : checked
        ? manual === 1 ? say("The other one listed here and any recommendations outside the pack need a manual check.") : say("The other {{count}} listed here and any recommendations outside the pack need a manual check.", { count: manual })
        : manual === 1 ? say("The one manual recommendation listed here and any recommendations outside the pack need a manual check.") : say("The {{count}} manual recommendations listed here and any recommendations outside the pack need a manual check.", { count: manual })
    return `${start} ${rest}`
  }
  if (!manual) {
    return checked === 1
      ? say("Level {{level}}: {{product}} checks all {{count}} recommendation automatically.", { ...values, count: checked })
      : say("Level {{level}}: {{product}} checks all {{count}} recommendations automatically.", { ...values, count: checked })
  }
  const start = total === 1
    ? say("Level {{level}}: {{product}} checks {{checked}} of {{count}} recommendation automatically.", { ...values, checked, count: total })
    : say("Level {{level}}: {{product}} checks {{checked}} of {{count}} recommendations automatically.", { ...values, checked, count: total })
  return `${start} ${manual === 1 ? say("The other one needs a manual check.") : say("The other {{count}} need a manual check.", { count: manual })}`
}

/** coverageStatement for the PDF. */
export function coverageLine(level: Pick<CisLevelReadiness, 'level' | 'coverage' | 'assessedAutomated' | 'denominator' | 'coverageSource' | 'enumerated' | 'denominatorIdentifiers'>): string {
  if (level.denominator === null && (level.denominatorIdentifiers ?? []).length) return say("No policy pack for Level {{level}} was assessed, so coverage of the full benchmark is not shown for it.", { level: level.level })
  if (level.denominator === null) return say("Coverage of the full benchmark is not shown because the list of all its automated recommendations is not available.")
  if (level.coverage === null) return say("Coverage of the full benchmark is not shown because the list of its recommendations marks none of Level {{level}} as automated.", { level: level.level })
  const coverage = say("Coverage: {{rate}} ({{assessed}} of {{total}} automated recommendations), source: {{source}}.", {
    rate: rateText(level.coverage), assessed: String(level.assessedAutomated), total: level.denominator, source: known(coverageSourceLabel(level.coverageSource)),
  })
  return level.enumerated === 0 && !level.assessedAutomated ? `${coverage} ${say("The pack policies do not name the recommendation numbers they implement, so none of them count.")}` : coverage
}

/** recommendationRemediation for the PDF: whether and why the product can remediate a recommendation. */
export function recommendationRemediationLine(result: Pick<RecommendationResult, 'settings'>, product: string): string {
  switch (recommendationRemediation(result).kind) {
    case 'manual': return say("Remediation: manual action. None of its settings are in the delivered benchmark pack, so {{product}} cannot write them.", { product })
    case 'partial': return result.settings.some(setting => setting.status === 'Review')
      ? say("Remediation: partly by {{product}} after a profile choice, partly manual action. {{product}} remediates its settings that are in the delivered benchmark pack; the others are not in the pack and need manual action. The pack holds alternative values for one of those settings: choose the profile before it can be remediated.", { product })
      : say("Remediation: partly by {{product}}, partly manual action. {{product}} remediates its settings that are in the delivered benchmark pack; the others are not in the pack and need manual action.", { product })
    case 'profile-choice': return say("Remediation: by {{product}} after a profile choice. The pack holds alternative values for one of its settings. Choose the profile before it can be remediated.", { product })
    case 'product': return say("Remediation: by {{product}}. Its settings are in the delivered benchmark pack. {{product}} remediates Different and Missing settings with a reviewed deployment.", { product })
  }
}

/** findingRemediationIndication for the PDF; a matching setting never reads as pending work. */
export function findingRemediationLine(status: Finding['status'], product: string): string {
  switch (findingRemediation(status)) {
    case 'profile-choice': return say("Remediation: by {{product}} after a profile choice. The pack holds alternative values for this setting. Choose the profile before it can be remediated.", { product })
    case 'remediable': return say("Remediation: by {{product}}. {{product}} can remediate this setting with a reviewed deployment.", { product })
    case 'no-change': return say("Remediation: by {{product}}. The setting already matches; no change is needed.", { product })
  }
}

/** manualRemediation for the PDF: these recommendations always need manual action. */
export function manualRemediationLine(item: Pick<ManualItemView, 'state'>, product: string): string {
  if (item.state === 'Manual') return say("Manual action. CIS lists it as a manual recommendation. {{product}} does not assess or remediate it.", { product })
  return item.state === 'Not assessed'
    ? say("Manual action. The delivered benchmark pack does not hold every setting it names. {{product}} remediates only its settings that are in the pack; the others need manual action.", { product })
    : say("Manual action. The delivered benchmark pack does not cover it. {{product}} does not assess or remediate it.", { product })
}
