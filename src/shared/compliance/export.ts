import { CIS_ASSIGNMENT_NOTES, cisAssignmentReview } from '../frameworks/cis-assignments'
import { excludedFindingKeys, readinessFor, type CisReadinessWorkspace } from '../frameworks/cis-readiness'
import { localDate } from '../frameworks/cis-exceptions'
import { inEnglish, known, say } from '../localize'
import { csvCell } from '../security'
import { frameworks } from '../frameworks/catalog'
import { UNSUPPORTED } from '../frameworks/coverage'
import type { Assessment, BaselinePolicy } from '../frameworks/policies'
import { recommendationsForFinding } from '../frameworks/cis-recommendations'
import { cisCertificationStatement, cisRemediationLimits, CIS_NOTICE, CIS_TENANT_NOT_CERTIFIED_NOTE, findingRemediationIndication } from '../frameworks/cis-certification'
import { comparisonCounts, type NativeAssessment } from './native'
import { COLLECTION_FAMILY_LABELS, COLLECTION_STATUS_LABELS, PLATFORM_LABELS, frameworkCoverageLabel } from './presentation'
import type { FrameworkAssessment } from './types'

/**
 * Framework report exports (PDF, CSV, JSON) built from a saved comparison or assessment.
 * Everything here is pure: exports never read the tenant again, so a saved result exports
 * exactly what was recorded. Values that could carry secrets are redacted on the way out.
 * The report headers follow the language of the interface for the PDFs; CSV and JSON files are
 * read by other tools and are always built in English.
 */

export const REDACTED = '[redacted]'

/**
 * Stated in every framework export, so a file read on its own cannot be mistaken for more.
 * `product` names the tool: TenuVault, or the customer's company on a white label PDF.
 */
export const exportLimitations = (product: string): string[] => [
  say("Independent {{product}} configuration comparison of the recorded Intune data. It is not an audit opinion, certification or complete framework assessment.", { product }),
  say("A configuration match does not prove that a setting is assigned to the right devices or enforced on them. Device state and effective access were not collected."),
  say("Results reflect the tenant at the collection date shown and were not collected again for this export."),
  say("Secret values, tokens and credentials are redacted from this export."),
]

/**
 * The limitations of CIS Benchmarks exports. TenuVault holds a CIS certification for a set
 * of benchmarks (cis-certification.ts), so a CIS report must not read as uncertified; what it
 * does not do is certify the tenant.
 */
export const cisExportLimitations = (product: string): string[] => [
  say("Independent {{product}} configuration comparison of the recorded Intune data with the benchmark pack. It is not an audit opinion or a complete benchmark assessment, and it does not certify the tenant's compliance.", { product }),
  ...exportLimitations(product).slice(1),
]

/** The limitations of the CSV and JSON exports, which always name TenuVault. */
export const EXPORT_LIMITATIONS = inEnglish(() => exportLimitations('TenuVault'))

/** The usage notice of a native comparison naming `product`; FRAMEWORK_USAGE_NOTICE itself names TenuVault. */
export const frameworkUsageNotice = (product: string) => say("Independent {{product}} configuration mapping. Framework names and identifiers are factual references. No publisher affiliation, endorsement, audit opinion, certification or complete compliance assessment is implied. Expected values are our technical interpretation. A configuration match does not prove effective access or device enforcement.", { product })

// Property names whose values are secrets, classified by meaning rather than by a whole-name
// list: real secrets arrive under compound and spelled-out names (wifiPassword, authToken,
// encryptionKey) that an enumeration misses, so a name built around a secret word is redacted
// unless what follows the word is a known configuration modifier (passwordMinimumLength,
// tokenLifetimeMinutes), which describes policy about secrets rather than holding one.
const KEY_STEMS = ["apikey", "privatekey", "presharedkey", "sharedkey", "recoverykey", "encryptionkey", "accesskey", "masterkey", "signingkey", "secretkey", "connectionstring"]
const PASSWORD_MODIFIERS = ["minimum", "maximum", "required", "expiration", "history", "previous", "block", "minutes", "lockout", "agedays", "complexity", "length", "enabled", "encryptionenabled", "encryptionprincipal", "reset", "warning", "quality", "signin", "inactivity"]
const TOKEN_MODIFIERS = ["lifetime", "expiration", "creation", "expiry", "usagecount", "name", "type"]
export function isSecretKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, "")
  if (name.includes("secret") || name.includes("credential")) return true
  if (KEY_STEMS.some((stem) => name.includes(stem))) return true
  if (name === "psk" || name.endsWith("psk") || name.startsWith("psk")) return true
  const passwordAt = Math.max(name.indexOf("password"), name.indexOf("passphrase"))
  if (passwordAt >= 0) {
    const after = name.slice(passwordAt + (name.startsWith("passphrase", passwordAt) ? "passphrase" : "password").length)
    if (!PASSWORD_MODIFIERS.some((modifier) => after.startsWith(modifier))) return true
  }
  const tokenAt = name.indexOf("token")
  if (tokenAt >= 0) {
    const after = name.slice(tokenAt + "token".length)
    if (!TOKEN_MODIFIERS.some((modifier) => after.startsWith(modifier))) return true
  }
  return false
}
// Strings that look like bearer tokens or JWTs wherever they appear.
const SECRET_TEXT = /(?:\bBearer\s+[A-Za-z0-9._~+/=-]{8,})|(?:\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})/g

/** Replaces token-like substrings in free text. */
export function redactText(value: string): string {
  return value.replace(SECRET_TEXT, REDACTED)
}

/**
 * A deep copy with secrets replaced: values under secret-named properties, the value of
 * Intune secret setting values (deviceManagementConfigurationSecretSettingValue) and
 * token-like strings. Structure and every other value stay as recorded.
 */
export function redactSecrets<T>(value: T): T {
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return redactText(item)
    if (Array.isArray(item)) return item.map(visit)
    if (!item || typeof item !== 'object') return item
    const source = item as Record<string, unknown>
    const secretValue = typeof source['@odata.type'] === 'string' && /SecretSettingValue$/i.test(source['@odata.type'])
    return Object.fromEntries(Object.entries(source).map(([key, child]) => [key, (secretValue && key === 'value') || (isSecretKey(key) && child !== null && typeof child !== 'boolean') ? REDACTED : visit(child)]))
  }
  return visit(value) as T
}

/**
 * Walks arrays and objects, replacing a non-null "value" with REDACTED when isEncrypted is true.
 * Run before redactSecrets because encrypted OMA-URI values have no secret-like property name.
 */
export function redactEncryptedValues<T>(value: T): T {
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit)
    if (!item || typeof item !== "object") return item
    const source = item as Record<string, unknown>
    return Object.fromEntries(Object.entries(source).map(([key, child]) => [key, source.isEncrypted === true && key === "value" && child !== null ? REDACTED : visit(child)]))
  }
  return visit(value) as T
}

/** Where a report is exported and for whom; the tenant name is a label only. */
export interface ExportContext {
  exportedAt: string
  tenantName?: string
  /** Optional local history and exceptions, never serialized as part of the report. */
  cisWorkspace?: CisReadinessWorkspace
}

/** A validated tenant label from untrusted input: a short single line, or undefined. */
export function tenantLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  // Control characters are intentionally removed from single-line tenant labels.
  // oxlint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return text ? text.slice(0, 120) : undefined
}

export interface ReportHeader {
  kind: 'native-comparison' | 'policy-pack-assessment'
  tenant: { id: string; name?: string }
  framework: { id: string; name: string; version: string; profile: string }
  assessedScope: string
  collectedAt: string
  exportedAt: string
  runId: string
  supportedCoverage: string[]
  unknowns: string[]
  limitations: string[]
  notice: string
  /** CIS Benchmarks only: what TenuVault can and cannot remediate. */
  remediationLimits?: string[]
  /** CIS Benchmarks only: the CIS notice for recommendations this tool does not include, with its link, unchanged. */
  cisNotice?: { text: string; url: string }
}

// Frameworks that left the catalog but whose saved assessments can still be exported.
const LEGACY_NAMES: Record<string, string> = { oib: 'OpenIntuneBaseline' }

function frameworkName(id: string): string {
  return frameworks.find(f => f.id === id)?.name ?? LEGACY_NAMES[id] ?? id
}

/** How much of the framework a comparison covers. */
export const coverageText = (framework: FrameworkAssessment): string =>
  frameworkCoverageLabel(framework) ?? say("{{count}} selected technical references. This subset is not the complete framework.", { count: framework.controls.length })

/** The identifying facts, coverage, unknowns and limits of a saved native comparison; `product` names the tool in its notices. */
export function nativeReportHeader(run: NativeAssessment, context: ExportContext, product = 'TenuVault'): ReportHeader {
  const framework = run.assessment.frameworks[0]
  if (!framework) throw new Error('No framework comparison is available.')
  const scope = run.assessment.scope
  const counts = comparisonCounts(run)
  const version = run.assessment.provenance.rulesetVersion
  const profile = run.frameworkId === 'essential-eight' ? say("Mapping {{version}}, maturity level {{level}}", { version, level: scope.essentialEightMaturityLevel ?? 1 })
    : run.frameworkId === 'def-stan' ? say("Mapping {{version}}, risk level {{level}}", { version, level: scope.defStanRiskLevel ?? 1 })
      : say("Mapping {{version}}", { version })
  const gaps = run.assessment.collectionCoverage.filter(f => f.status !== 'complete' || f.errors.length)
  return {
    kind: 'native-comparison',
    tenant: { id: run.tenantId, ...(context.tenantName ? { name: context.tenantName } : {}) },
    framework: { id: run.frameworkId, name: framework.framework.name, version: framework.framework.version, profile },
    assessedScope: say("Platforms: {{platforms}}. Selected Intune configuration and optional Conditional Access policies only.", { platforms: (scope.platforms ?? []).map(p => known(PLATFORM_LABELS[p] ?? p)).join(', ') || say("all supported platforms") }),
    collectedAt: run.assessment.provenance.collectedAt ?? run.assessment.generatedAt,
    exportedAt: context.exportedAt,
    runId: run.runId,
    supportedCoverage: [
      coverageText(framework),
      say("{{matches}} matches, {{different}} different, {{missing}} missing capabilities.", { matches: counts.matches, different: counts.different, missing: counts.missing }),
    ],
    unknowns: [
      say("{{unchecked}} capabilities could not be checked; {{outside}} are outside the selected scope.", { unchecked: counts.unableToCheck, outside: counts.outsideScope }),
      ...gaps.map(f => {
        const values = { family: known(COLLECTION_FAMILY_LABELS[f.family] ?? f.family), status: known(COLLECTION_STATUS_LABELS[f.status] ?? f.status) }
        return f.errors.length ? say("{{family}}: {{status}} ({{errors}})", { ...values, errors: f.errors.map(error => known(redactText(error))).join(' ') }) : say("{{family}}: {{status}}", values)
      }),
      say("Group membership, filter evaluation and device enforcement are unverified."),
    ],
    limitations: [...exportLimitations(product), ...(framework.framework.note ? [known(framework.framework.note)] : [])],
    // The licence notice of the publisher prints as recorded.
    notice: [frameworkUsageNotice(product), run.licenseNotice].filter(Boolean).join(' '),
  }
}

/** JSON export of a saved native comparison: the report header and the redacted recorded result. */
export function nativeExportJSON(run: NativeAssessment, context: ExportContext): string {
  return JSON.stringify({ report: inEnglish(() => nativeReportHeader(run, context)), result: redactSecrets(run) }, null, 2)
}

function headerRows(header: ReportHeader): unknown[][] {
  return [
    ['Report', header.kind === 'native-comparison' ? 'TenuVault independent configuration comparison' : 'TenuVault policy pack assessment'],
    ['Tenant', header.tenant.name ? `${header.tenant.name} (${header.tenant.id})` : header.tenant.id],
    ['Framework', `${header.framework.name} ${header.framework.version}`.trim()],
    ['Profile', header.framework.profile],
    ['Assessed scope', header.assessedScope],
    ['Collected', header.collectedAt],
    ['Exported', header.exportedAt],
    ['Run', header.runId],
    ...header.supportedCoverage.map(line => ['Supported coverage', line]),
    ...header.unknowns.map(line => ['Unknown', line]),
    ...header.limitations.map(line => ['Limitation', line]),
    ['Notice', header.notice],
    ...(header.remediationLimits ?? []).map(line => ['Remediation limit', line]),
    ...(header.cisNotice ? [['CIS notice', `${header.cisNotice.text} ${header.cisNotice.url}`]] : []),
    [],
  ]
}

const toCSV = (rows: unknown[][]) => rows.map(row => row.map(cell => csvCell(typeof cell === 'string' ? redactText(cell) : cell)).join(',')).join('\r\n')

/** CSV export of a saved native comparison: header rows, then one row per setting observation. */
export function nativeExportCSV(run: NativeAssessment, context: ExportContext): string {
  const rows: unknown[][] = [...headerRows(inEnglish(() => nativeReportHeader(run, context))),
    ['Capability', 'Platform', 'Setting', 'Status', 'Expected', 'Observed', 'Policy ID', 'Policy name', 'Assignment', 'Reason']]
  for (const cap of run.assessment.capabilities) for (const check of cap.checks) {
    rows.push([cap.capability.name, cap.capability.platform, check.settingId, check.assessmentStatus === 'checked' ? check.result ?? 'unableToCheck' : check.assessmentStatus,
      check.expectedValue, check.actualValue ?? 'Not available', check.policyId, check.policyName, check.assignment?.state ?? 'unknown', check.reason])
  }
  for (const control of run.assessment.frameworks[0]?.controls ?? []) if (control.unavailableCheck) {
    rows.push([control.control.title, '', control.control.id, control.unavailableCheck.assessmentStatus, '', 'Not available', '', '', '', control.unavailableCheck.reason ?? 'No supported detector.'])
  }
  return toCSV(rows)
}

/** A saved policy pack assessment as stored in the framework workspace. */
export interface SavedAssessment {
  assessment: Assessment
  policies: BaselinePolicy[]
  creation?: { success: boolean; results: { name: string; id?: string; error?: string }[] }
}

/** The identifying facts, coverage, unknowns and limits of a saved policy pack assessment; `product` names the tool in its limitations. */
export function workspaceReportHeader(saved: SavedAssessment, context: ExportContext, product = 'TenuVault'): ReportHeader {
  const { assessment } = saved
  const count = (status: string) => assessment.findings.filter(f => f.status === status).length
  const unavailable = assessment.findings.filter(f => f.observed.some(o => !o.targeting || o.targeting.state === 'unavailable')).length
  const cis = assessment.frameworkId === 'cis-benchmarks'
  const evidenceNote = assessment.organizationalEvidence?.note
  return {
    kind: 'policy-pack-assessment',
    tenant: { id: assessment.tenantId, ...(context.tenantName ? { name: context.tenantName } : {}) },
    framework: { id: assessment.frameworkId, name: known(frameworkName(assessment.frameworkId)), version: '', profile: assessment.reference },
    assessedScope: say("Settings Catalog policies of the tenant ({{read}} read) compared with {{pack}} pack policies and their root settings.", { read: assessment.policyCount, pack: saved.policies.length }),
    collectedAt: assessment.assessedAt,
    exportedAt: context.exportedAt,
    runId: assessment.runId,
    supportedCoverage: [
      say("Settings Catalog root settings and their nested values; assignment targets, exclusions and filter references reported separately."),
      say("{{present}} present, {{missing}} missing, {{different}} different, {{review}} to review.", { present: count('Present'), missing: count('Missing'), different: count('Different'), review: count('Review') }),
    ],
    unknowns: [
      say("{{count}} findings need review because the pack holds alternative values.", { count: count('Review') }),
      say("{{count}} findings have assignment evidence that could not be read.", { count: unavailable }),
      say("Not assessed: {{areas}}.", { areas: UNSUPPORTED.map(known).join('; ') }),
      evidenceNote ? known(evidenceNote) : say("Organizational evidence requires a separate assessment."),
    ],
    limitations: [...(cis ? cisExportLimitations(product) : exportLimitations(product)), say("\"Present\" means a matching configuration exists; it does not mean the setting is assigned or enforced.")],
    // CIS Benchmarks names the certified scope instead of the generic no-certification line. CIS
    // statements, the CIS notice, the limits of remediation and licence notices print in English.
    notice: (cis
      ? [cisCertificationStatement(product), CIS_TENANT_NOT_CERTIFIED_NOTE]
      : [say("Framework names are factual references. No publisher affiliation, endorsement or certification is implied. The source version and profile are as entered by the administrator."),
        frameworks.find(f => f.id === assessment.frameworkId)?.licenseNotice]).filter(Boolean).join(' '),
    ...(cis ? { remediationLimits: cisRemediationLimits(product), cisNotice: { text: CIS_NOTICE.text, url: CIS_NOTICE.url } } : {}),
  }
}

export function scoreExclusions(saved: SavedAssessment, context: ExportContext) {
  if (!context.cisWorkspace || saved.assessment.frameworkId !== 'cis-benchmarks') return new Set<string>()
  const summary = readinessFor(saved, context.cisWorkspace, localDate(context.exportedAt))
  return excludedFindingKeys(summary, saved.assessment, saved.policies)
}

/**
 * Each finding with the id and title of the pack recommendations it implements, when the pack
 * lists them, and for CIS Benchmarks whether TenuVault can remediate it.
 */
function withRecommendations(saved: SavedAssessment, context: ExportContext): SavedAssessment {
  const excluded = scoreExclusions(saved, context)
  const identified = saved.policies.some(policy => policy.recommendations?.length)
  const cis = saved.assessment.frameworkId === 'cis-benchmarks'
  if (!identified && !cis) return saved
  return { ...saved, assessment: { ...saved.assessment, findings: saved.assessment.findings.map(finding => ({ ...finding,
    ...(identified ? { recommendations: recommendationsForFinding(saved.policies, finding).map(({ id, title }) => ({ id, title })) } : {}),
    ...(cis ? {
      excludedFromScore: excluded.has(finding.key),
      assignmentReview: cisAssignmentReview(finding)?.state ?? null,
      remediationCapability: (({ label, reason }) => ({ label, reason }))(findingRemediationIndication(finding.status)),
    } : {}),
  })) } }
}

/** The CIS disclosures above a findings table: the CIS notice with its link, the certified scope and the limits of remediation. */
function cisPreambleRows(header: ReportHeader): unknown[][] {
  return [
    ['Notice', header.cisNotice ? `${header.cisNotice.text} ${header.cisNotice.url}` : ''],
    ['Certification', header.notice],
    ...(header.remediationLimits ?? []).map(line => ['Remediation limit', line]),
    [],
  ]
}

/** JSON export of a saved policy pack assessment, redacted. */
export function workspaceExportJSON(saved: SavedAssessment, context: ExportContext): string {
  return inEnglish(() => JSON.stringify({ report: workspaceReportHeader(saved, context), result: redactSecrets(withRecommendations(saved, context)) }, null, 2))
}

/** JSON export of every saved assessment of a workspace, each with its own report header. */
export function workspaceHistoryJSON(history: SavedAssessment[], context: ExportContext): string {
  const cis = history.some(saved => saved.assessment.frameworkId === 'cis-benchmarks')
  return inEnglish(() => JSON.stringify({ exportedAt: context.exportedAt, limitations: cis ? cisExportLimitations('TenuVault') : EXPORT_LIMITATIONS,
    assessments: history.map(saved => ({ report: workspaceReportHeader(saved, context), result: redactSecrets(withRecommendations(saved, context)) })) }, null, 2))
}

/**
 * CSV export of a saved pack assessment, one row per finding. The default layout puts the report
 * header rows above the table. The table layout, used for CIS, carries the tenant, profile,
 * assessment time and run as columns; above its column header it has only the CIS disclosures
 * (notice with link, certified scope and limits of remediation) as two-cell rows and an empty
 * row, so the table parses from the row after the first empty one. CIS findings also carry
 * whether TenuVault can remediate them.
 */
export function workspaceExportCSV(saved: SavedAssessment, context: ExportContext, options: { layout?: 'report' | 'table' } = {}): string {
  // Recommendation columns appear only for packs that list their recommendations.
  const identified = saved.policies.some(policy => policy.recommendations?.length)
  const table = options.layout === 'table'
  const { assessment } = saved
  const tenant = context.tenantName ? `${context.tenantName} (${assessment.tenantId})` : assessment.tenantId
  const cis = assessment.frameworkId === 'cis-benchmarks'
  const header = inEnglish(() => workspaceReportHeader(saved, context))
  const excluded = scoreExclusions(saved, context)
  const rows: unknown[][] = [...(table ? (cis ? cisPreambleRows(header) : []) : headerRows(header)),
    [...(identified ? ['Recommendation ID', 'Recommendation title'] : []), 'Pack policy', 'Setting', 'Status', 'Recommended', 'Observed policies', 'Observed values', 'Assignment evidence',
      ...(table ? ['Tenant', 'Profile', 'Assessed', 'Exported', 'Run'] : []), ...(cis ? ['Assignment targets', 'Assignment review', 'Excluded from score', 'Remediation capability'] : [])]]
  for (const original of assessment.findings) {
    const finding = redactSecrets(original)
    const review = cis && cisAssignmentReview(original)
    const recommendations = identified ? recommendationsForFinding(saved.policies, finding) : []
    rows.push([...(identified ? [recommendations.map(item => item.id).join('; '), recommendations.map(item => item.title).join('; ')] : []),
      finding.policyName, finding.settingId, finding.status, JSON.stringify(finding.recommended),
      finding.observed.map(o => `${o.policyName} (${o.policyId})`).join('; ') || 'None',
      finding.observed.map(o => JSON.stringify(o.value)).join('; '),
      finding.observed.map(o => o.targeting?.state ?? 'unknown').join('; ') || 'unknown',
      ...(table ? [tenant, assessment.reference, assessment.assessedAt, context.exportedAt, assessment.runId] : []),
      ...(cis ? [finding.observed.map(o => JSON.stringify(o.targeting?.targets ?? null)).join('; '),
        review ? CIS_ASSIGNMENT_NOTES[review.state] : '', excluded.has(finding.key), (({ label, reason }) => `${label}. ${reason}`)(findingRemediationIndication(finding.status))] : [])])
  }
  return toCSV(rows)
}
