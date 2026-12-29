// i18n-ignore-file: builds CSV and JSON export files, which stay English
import { CIS_ASSIGNMENT_NOTES } from "../../../shared/frameworks/cis-assignments"
import { uiEnglish } from "../../lib/i18n"
import { csvCell } from "../../../shared/security"
import { redactSecrets, redactText } from "../../../shared/compliance/export"
import type { FrameworkScore } from "../scores/api"
import { CLASSIFICATION_LABELS, STATUS_LABELS, type Finding as HygieneFinding } from "../hygiene/api"
import type { Finding as HealthFinding } from "../health-review/api"
import type { AdoptionState, Customization } from "../standards/api"
import type { DeviationEntry } from "../governance/model"
import { levelHeadline, ratePercent, type CisReadinessSummary } from "../../../shared/frameworks/cis-readiness"
import { isCertifiedReadinessLevel, type AssessedPack } from "../../../shared/frameworks/cis-display"
import { recommendationTotals } from "../../../shared/frameworks/cis-recommendations"
import { CIS_CERTIFICATION_STATEMENT, CIS_CERTIFIED_SEGMENTS, CIS_NOTICE, CIS_REMEDIATION_LIMITS, CIS_TENANT_NOT_CERTIFIED_NOTE, manualRemediation, recommendationRemediation, type RemediationIndication } from "../../../shared/frameworks/cis-certification"

/**
 * CSV and JSON exports for the governance tabs (scores, hygiene, health review and
 * standards), built only from the view models the tabs already show. Fields are picked
 * explicitly, so stored evidence, hashes, parameters and overlay values never leave in
 * an export, and every string passes the same redaction as the framework exports.
 */

export type GovernanceExportKind = "scores" | "hygiene" | "health" | "standards" | "cis-readiness" | "evidence-pack" | "deviations"

/** Shown at the top of every evidence pack, so a reader knows what the files are and are not. */
export const GOVERNANCE_EVIDENCE_NOTICE = "TenuVault governance evidence for one tenant, built from saved framework comparisons, the latest hygiene scan of a backup, and stored standards records. Scores compare Intune and Conditional Access configuration with a technical mapping; they do not prove enforcement on devices or compliance with a full framework. Changes made outside TenuVault are not shown; use the Microsoft Entra and Intune audit logs for those."

/** "scores-contoso-2026-10-13", without an extension, following driftExportName. */
export function governanceExportName(kind: GovernanceExportKind, tenantName: string | null | undefined, exportedAt: string): string {
  const slug = (tenantName ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  const day = exportedAt.slice(0, 10)
  return [kind, slug, day].filter(Boolean).join("-")
}

const toCsv = (rows: unknown[][]): string =>
  rows.map((row) => row.map((cell) => csvCell(typeof cell === "string" ? redactText(cell) : cell)).join(",")).join("\r\n")

const toJson = (value: unknown): string => JSON.stringify(redactSecrets(value), null, 2)

const PLATFORM_LABELS: Record<string, string> = { windows: "Windows", macos: "macOS", ios: "iOS", android: "Android", tenant: "Conditional Access" }

// --------------------------------------------------------------------------- scores

function scoreRow(framework: FrameworkScore) {
  const latest = framework.latest
  if (!latest) {
    return {
      framework: framework.frameworkName,
      frameworkId: framework.frameworkId,
      version: null,
      profile: null,
      mapping: null,
      state: framework.state,
      score: null,
      coverage: null,
      matching: null,
      different: null,
      missing: null,
      unknown: null,
      outsideScope: null,
      gaps: null,
      assessedAt: null,
      ageDays: null,
      stale: null,
      partialCollection: null,
      scope: null,
      topGaps: [] as string[],
      message: framework.message,
    }
  }
  const { identity, freshness, score } = latest
  return {
    framework: identity.frameworkName || framework.frameworkName,
    frameworkId: framework.frameworkId,
    version: identity.frameworkVersion,
    profile: identity.profile,
    mapping: identity.rulesetVersion,
    state: framework.state,
    score: score.score,
    coverage: score.coverage,
    matching: score.counts.matching,
    different: score.counts.different,
    missing: score.counts.missing,
    unknown: score.counts.unknown,
    outsideScope: score.counts.outsideScope,
    gaps: latest.gapCount,
    assessedAt: freshness.assessedAt,
    ageDays: freshness.ageDays,
    stale: freshness.stale,
    partialCollection: latest.incompleteCollection.join("; "),
    scope: identity.platforms.map((platform) => PLATFORM_LABELS[platform] ?? platform).join(", "),
    // Each gap is labelled with how it was counted, the same words as the card.
    topGaps: latest.topGaps.map((gap) => `${gap.capabilityName} (${gap.countedAs.replace(/\.$/, "")}; ${gap.ranking.level})`),
    message: framework.message,
  }
}

const SCORE_HEADERS = ["Framework", "Version", "Profile", "Mapping", "State", "Score (%)", "Coverage (%)", "Matching", "Different", "Missing", "Unknown", "Outside scope", "Gaps", "Assessed", "Age (days)", "Stale", "Partial collection", "Scope", "Top gaps", "Message"]

export function scoresCsv(frameworks: FrameworkScore[]): string {
  const rows = frameworks.map((framework) => {
    const row = scoreRow(framework)
    return [row.framework, row.version ?? "", row.profile ?? "", row.mapping ?? "", row.state, row.score ?? "", row.coverage ?? "", row.matching ?? "", row.different ?? "", row.missing ?? "", row.unknown ?? "", row.outsideScope ?? "", row.gaps ?? "", row.assessedAt ?? "", row.ageDays ?? "", row.stale === null ? "" : row.stale ? "yes" : "no", row.partialCollection ?? "", row.scope ?? "", row.topGaps.join("; "), row.message ?? ""]
  })
  return toCsv([SCORE_HEADERS, ...rows])
}

export function scoresJson(frameworks: FrameworkScore[], tenantName: string | null, exportedAt: string): string {
  return toJson({ exportedAt, tenant: tenantName, frameworks: frameworks.map(scoreRow) })
}

// --------------------------------------------------------------------------- hygiene

function hygieneRow(finding: HygieneFinding, ruleName: (id: string) => string) {
  return {
    finding: finding.title,
    id: finding.id,
    rule: ruleName(finding.ruleId),
    ruleId: finding.ruleId,
    classification: uiEnglish(CLASSIFICATION_LABELS[finding.classification]),
    severity: finding.severity,
    status: uiEnglish(STATUS_LABELS[finding.status]),
    policies: finding.policies.map((policy) => `${policy.name} (${policy.folder})`),
    collectedAt: finding.collectedAt,
    firstSeenAt: finding.firstSeenAt,
    lastSeenAt: finding.lastSeenAt,
  }
}

const HYGIENE_HEADERS = ["Finding", "Rule", "Classification", "Severity", "Status", "Policies", "Collected", "First seen", "Last seen", "Finding ID"]

export function hygieneCsv(findings: HygieneFinding[], ruleName: (id: string) => string): string {
  const rows = findings.map((finding) => {
    const row = hygieneRow(finding, ruleName)
    return [row.finding, row.rule, row.classification, row.severity, row.status, row.policies.join("; "), row.collectedAt, row.firstSeenAt, row.lastSeenAt, row.id]
  })
  return toCsv([HYGIENE_HEADERS, ...rows])
}

export function hygieneJson(findings: HygieneFinding[], ruleName: (id: string) => string, tenantName: string | null, exportedAt: string): string {
  return toJson({ exportedAt, tenant: tenantName, findings: findings.map((finding) => hygieneRow(finding, ruleName)) })
}

// --------------------------------------------------------------------------- health

function healthRow(finding: HealthFinding) {
  return {
    finding: finding.title,
    id: finding.id,
    check: finding.check,
    severity: finding.severity,
    state: finding.state,
    reason: finding.reason,
    owner: finding.owner,
    acknowledgedBy: finding.acknowledgedBy,
    acknowledgedAt: finding.acknowledgedAt,
    occurrences: finding.occurrence,
    firstSeenAt: finding.firstSeenAt,
    lastSeenAt: finding.lastSeenAt,
    observedAt: finding.observedAt,
    resolvedAt: finding.resolvedAt,
  }
}

const HEALTH_HEADERS = ["Finding", "Check", "Severity", "State", "Reason", "Owner", "Acknowledged by", "Acknowledged at", "Occurrences", "First seen", "Last checked", "Evidence read", "Resolved at", "Finding ID"]

export function healthCsv(findings: HealthFinding[]): string {
  const rows = findings.map((finding) => {
    const row = healthRow(finding)
    return [row.finding, row.check, row.severity, row.state, row.reason, row.owner ?? "", row.acknowledgedBy ?? "", row.acknowledgedAt ?? "", row.occurrences, row.firstSeenAt, row.lastSeenAt, row.observedAt ?? "", row.resolvedAt ?? "", row.id]
  })
  return toCsv([HEALTH_HEADERS, ...rows])
}

export function healthJson(findings: HealthFinding[], tenantName: string | null, exportedAt: string): string {
  return toJson({ exportedAt, tenant: tenantName, findings: findings.map(healthRow) })
}

// --------------------------------------------------------------------------- standards

function standardRow(state: AdoptionState) {
  return {
    standard: state.title,
    standardKey: state.standardKey,
    status: state.status,
    adoptedVersion: state.adoptedVersion,
    configuredVersion: state.configuredVersion,
    latestVersion: state.latestVersion,
    upgradePending: state.pendingUpgrade,
    deviations: state.deviations,
    unknownPolicies: state.unknownPolicies,
    assessedAt: state.assessedAt,
    freshness: state.freshness,
  }
}

const STANDARD_HEADERS = ["Standard", "Standard key", "Status", "Adopted version", "Configured version", "Latest version", "Upgrade pending", "Deviations", "Unknown policies", "Assessed", "Freshness"]

export function standardsCsv(states: AdoptionState[]): string {
  const rows = states.map((state) => {
    const row = standardRow(state)
    return [row.standard, row.standardKey, row.status, row.adoptedVersion ?? "", row.configuredVersion, row.latestVersion ?? "", row.upgradePending ? "yes" : "no", row.deviations ?? "", row.unknownPolicies ?? "", row.assessedAt ?? "", row.freshness]
  })
  return toCsv([STANDARD_HEADERS, ...rows])
}

export function standardsJson(states: AdoptionState[], tenantName: string | null, exportedAt: string): string {
  return toJson({ exportedAt, tenant: tenantName, adoptions: states.map(standardRow) })
}

const DEVIATION_HEADERS = ["Deviation", "Kind", "Setting", "Policy", "Owner or approver", "Reason", "Status", "Decided", "Evidence", "Expires", "Expired"]

export function deviationsCsv(entries: DeviationEntry[]): string {
  return toCsv([DEVIATION_HEADERS, ...entries.map((entry) => [entry.title, entry.kind, entry.settingKey ?? "", entry.policyName ?? "", entry.owner ?? "", entry.reason, entry.status, entry.decidedAt ?? "", entry.evidenceAt ?? "", entry.expiresAt ?? "", entry.expired ? "yes" : "no"])])
}

export function deviationsJson(entries: DeviationEntry[], tenantName: string | null, exportedAt: string): string {
  return toJson({ exportedAt, tenant: tenantName, deviations: entries })
}

/**
 * One dated evidence pack for an auditor or customer review: the notice, the tenant,
 * how fresh each section is, then scores, hygiene findings, adoption states,
 * customizations and the accepted deviations register. Built only from the rows the
 * Governance screens already export, with the same redaction.
 */
export function evidencePackJson(pack: {
  tenant: string | null
  exportedAt: string
  frameworks: FrameworkScore[]
  findings: HygieneFinding[]
  ruleName: (id: string) => string
  adoptions: AdoptionState[]
  customizations: Customization[]
  deviations: DeviationEntry[]
  freshness: { scoresAssessedAt: string | null; hygieneCollectedAt: string | null; standardsAssessedAt: string | null }
}): string {
  return toJson({
    notice: GOVERNANCE_EVIDENCE_NOTICE,
    tenant: pack.tenant,
    exportedAt: pack.exportedAt,
    freshness: pack.freshness,
    scores: pack.frameworks.map(scoreRow),
    hygiene: pack.findings.map((finding) => hygieneRow(finding, pack.ruleName)),
    adoptions: pack.adoptions.map(standardRow),
    // The documented organization value stays out of the pack: it is free text an admin
    // typed, and this file is made to be handed to auditors.
    customizations: pack.customizations.map((record) => ({ title: record.title, settingKey: record.settingKey, policyName: record.policyName, hasValue: !!record.value, reason: record.reason, owner: record.owner, status: record.status, expiresAt: record.expiresAt ?? null, version: record.version })),
    deviations: pack.deviations,
  })
}

// --------------------------------------------------------------------------- cis readiness

/**
 * One Level of a readiness export: one headline rate named by its basis, in percent like the
 * CIS page, the rate with exclusions next to it and the settings counts as counts only.
 */
function cisReadinessRow(summary: CisReadinessSummary, level: CisReadinessSummary["levels"][number]) {
  const head = levelHeadline(level)
  return {
    benchmark: summary.benchmark,
    version: summary.version,
    level: level.level,
    state: "Assessed",
    headline: head.label,
    passRatePercent: ratePercent(head.rate),
    passRateWithExclusionsPercent: ratePercent(head.adjusted),
    exclusions: head.exclusions,
    exclusionsAsOf: head.exclusionsAsOf,
    assessedSettings: level.assessedSettings,
    present: level.present,
    different: level.different,
    missing: level.missing,
    review: level.review,
    presentInUnassignedPolicies: level.presentInUnassigned,
    assignmentReviews: (level.assignmentReviews ?? []).map(review => ({ ...review, note: CIS_ASSIGNMENT_NOTES[review.state] })),
    exceptions: (level.exceptions ?? []).map(item => ({
      policyName: item.policyName, settingId: item.settingId, owner: item.owner, expiresOn: item.expiresOn, reason: item.reason,
    })),
    assessedAutomated: level.assessedAutomated,
    enumerated: level.enumerated,
    denominator: level.denominator,
    coveragePercent: ratePercent(level.coverage),
    notAssessed: level.notAssessed,
    ...(level.recommendations?.length ? {
      recommendationsExcepted: level.recommendationsExcepted,
      recommendationTotals: recommendationTotals(level.recommendations),
      recommendations: level.recommendations.map(({ id, title, level, result, settings }) => ({ id, title, level, result, settings: settings.map(({ id, status }) => ({ id, status })), remediationCapability: remediationJson(recommendationRemediation({ settings })) })),
    } : {}),
    manualNote: summary.manualNote,
    manual: (level.manual ?? []).map(item => ({
      identifier: item.identifier, level: item.level, title: item.title ?? null, state: item.state,
      description: item.description ?? null, impact: item.impact ?? null, audit: item.audit ?? null, remediation: item.remediation ?? null,
      fallback: item.hasText ? null : summary.manualFallback, fallbackUrl: item.hasText ? null : summary.manualFallbackUrl,
      remediationCapability: remediationJson(manualRemediation(item)),
    })),
  }
}

/** Whether TenuVault can remediate a recommendation, as readiness exports state it. */
const remediationJson = ({ label, reason }: RemediationIndication) => ({ label, reason })
const remediationText = ({ label, reason }: RemediationIndication) => `${label}. ${reason}`

function cisManualRow(summary: CisReadinessSummary, level: CisReadinessSummary["levels"][number], item: NonNullable<CisReadinessSummary["levels"][number]["manual"]>[number]) {
  return {
    benchmark: summary.benchmark, version: summary.version, level: level.level, state: item.state,
    identifier: item.identifier, title: item.title ?? "",
    description: item.description ?? "", impact: item.impact ?? "", audit: item.audit ?? "", remediation: item.remediation ?? "",
    fallback: item.hasText ? "" : summary.manualFallback,
    remediationCapability: remediationJson(manualRemediation(item)),
  }
}

const CIS_READINESS_HEADERS = ["Benchmark", "Version", "Level", "Headline", "Pass rate (%)", "Pass rate with exclusions (%)", "Exclusions", "Exclusions as of", "Assessed settings", "Present", "Different", "Missing", "Review", "Present in unassigned policies", "Assessed automated", "Enumerated", "Denominator", "Coverage (%)", "Not assessed or not covered", "Note", "State", "Identifier", "Title", "Exceptions", "Remediation capability"]
/** A row with only the leading Benchmark, Version and Level cells and the trailing cells from Note on. */
const cisLineRow = (benchmark: string, version: string, level: number | "", tail: unknown[]) => [benchmark, version, level, ...Array(16).fill(""), ...tail]

export function cisReadinessCsv(summary: CisReadinessSummary): string {
  // The catalog display name of a delivered pack names the benchmark; Build Kit packs keep the id.
  const benchmark = summary.benchmarkName ?? summary.benchmark
  const rows: unknown[][] = summary.levels.map((level) => {
    const row = cisReadinessRow(summary, level)
    const exceptionsText = row.exceptions.map(item => `${item.policyName} | ${item.settingId} | ${item.owner} | ${item.expiresOn} | ${item.reason}`).join("; ")
    return [benchmark, row.version, row.level, row.headline, row.passRatePercent ?? "", row.passRateWithExclusionsPercent ?? "", row.exclusions, row.exclusionsAsOf, row.assessedSettings, row.present, row.different, row.missing, row.review, row.presentInUnassignedPolicies ?? "", row.assessedAutomated ?? "", row.enumerated, row.denominator ?? "", row.coveragePercent ?? "", row.notAssessed.join("; "), row.manualNote, row.state, "", "", exceptionsText, ""]
  })
  for (const level of summary.levels) {
    for (const review of level.assignmentReviews ?? []) {
      const evidence = review.policies.map(policy => `${policy.policyName} (${policy.policyId}) ${policy.matches ? "matches" : "differs"} ${policy.targeting?.state ?? "unknown"} ${JSON.stringify(policy.targeting?.targets ?? null)}`).join("; ")
      rows.push(cisLineRow(benchmark, summary.version, level.level, [CIS_ASSIGNMENT_NOTES[review.state], "Assignment review", review.settingId, evidence, "", ""]))
    }
    for (const item of level.manual ?? []) {
      const row = cisManualRow(summary, level, item)
      rows.push(cisLineRow(benchmark, row.version, row.level, [row.fallback, row.state, row.identifier, row.title, "", remediationText(manualRemediation(item))]))
    }
  }
  // The CIS notice for recommendations this tool does not include, on every export.
  rows.push(cisLineRow(benchmark, summary.version, "", [`${summary.manualFallback} ${summary.manualFallbackUrl}`, "Notice", "", "", "", ""]))
  // The certified scope and the limits of remediation, on every export.
  rows.push(cisLineRow(benchmark, summary.version, "", [`${CIS_CERTIFICATION_STATEMENT} ${CIS_TENANT_NOT_CERTIFIED_NOTE}`, "Certification", "", "", "", ""]))
  rows.push(cisLineRow(benchmark, summary.version, "", [CIS_REMEDIATION_LIMITS.join(" "), "Remediation limits", "", "", "", ""]))
  // Packs that list their recommendations add one row per recommendation and a Mapped settings column.
  const recommendations = summary.levels.flatMap(level => level.recommendations ?? [])
  if (!recommendations.length) return toCsv([CIS_READINESS_HEADERS, ...rows])
  const recommendationRows = recommendations.map(item => cisLineRow(benchmark, summary.version, item.level, [item.result, "Recommendation", item.id, item.title, "", remediationText(recommendationRemediation(item)), item.settings.map(setting => `${setting.id} ${setting.status}`).join("; ")]))
  return toCsv([[...CIS_READINESS_HEADERS, "Mapped settings"], ...rows.map(row => [...row, ""]), ...recommendationRows])
}

/** The certified scope in a readiness JSON export, with whether each Level of this export is inside it, by the rule of the CIS Certified label. */
function cisCertificationJson(summary: CisReadinessSummary, pack: AssessedPack | undefined) {
  return {
    statement: CIS_CERTIFICATION_STATEMENT,
    certifiedScope: CIS_CERTIFIED_SEGMENTS.map(segment => ({ benchmark: segment.benchmark, version: segment.version, levels: [...segment.levels], name: segment.name })),
    levels: summary.levels.map(level => ({ level: level.level, certified: isCertifiedReadinessLevel(summary, level.level, pack) })),
    note: CIS_TENANT_NOT_CERTIFIED_NOTE,
  }
}

/** `pack` is the pack the assessment compared, which decides the certification as the CIS Certified label does; without it no Level is certified. */
export function cisReadinessJson(summary: CisReadinessSummary, tenantName: string | null, exportedAt: string, pack?: AssessedPack): string {
  const manualItems = summary.levels.flatMap(level => (level.manual ?? []).map(item => cisManualRow(summary, level, item)))
  return toJson({ exportedAt, tenant: tenantName, benchmark: summary.benchmark, ...(summary.benchmarkName ? { benchmarkName: summary.benchmarkName } : {}), version: summary.version, manualNote: summary.manualNote, manualFallback: summary.manualFallback, manualFallbackUrl: summary.manualFallbackUrl, certification: cisCertificationJson(summary, pack), remediationLimits: [...CIS_REMEDIATION_LIMITS], cisNotice: { text: CIS_NOTICE.text, url: CIS_NOTICE.url }, levels: summary.levels.map((level) => cisReadinessRow(summary, level)), manualItems })
}
