import { afterEach, describe, expect, it, vi } from "vitest"
import { fillText, setSpeaker } from "../src/shared/localize"
import { coverageLine, exclusionsLine, findingRemediationLine, levelCheckLine, levelHeadlineText, manualRemediationLine, rateText, recommendationRemediationLine, unassignedLine } from "../src/shared/compliance/cis-report-text"
import { frameworkUsageNotice, nativeExportCSV, nativeExportJSON, workspaceExportCSV, workspaceExportJSON, workspaceHistoryJSON } from "../src/shared/compliance/export"
import { FRAMEWORK_USAGE_NOTICE } from "../src/shared/compliance/native"
import { generateCisReadinessPDF, generateNativeFrameworkPDF, generateWorkspaceAssessmentPDF } from "../src/shared/compliance/report-pdf"
import { CIS_CERTIFICATION_HEADLINE, CIS_NOT_CERTIFIED_NOTE, findingRemediationIndication, manualRemediation, recommendationRemediation } from "../src/shared/frameworks/cis-certification"
import { MANUAL_RECOMMENDATIONS_FALLBACK, type ManualItemView } from "../src/shared/frameworks/cis-manual"
import type { RecommendationResult } from "../src/shared/frameworks/cis-recommendations"
import { coverageStatement, exclusionsText, formatRate, headlineLabel, levelCheckSummary, unassignedText, type CisLevelReadiness } from "../src/shared/frameworks/cis-readiness"
import type { DrillItem, DrillRecord } from "../src/shared/intune/drill"
import { generateDrillPdf } from "../src/shared/intune/drill-pdf"
import { CIS_CONTEXT, EXPORTED_AT, cisSummary, nativeRun, workspaceAssessment } from "./pdf-report-fixtures"
import { pdfText } from "./pdf-text"

const german = vi.hoisted(() => ({ known: {} as Record<string, string> }))
// known() with a small catalog, which like the real one follows the speaker.
vi.mock("../src/shared/localize", async (original) => {
  const actual = await original<typeof import("../src/shared/localize")>()
  return { ...actual, known: (text: string) => actual.sayLocale("en") === "en" ? text : german.known[text] ?? text }
})

const context = { exportedAt: EXPORTED_AT, tenantName: "Contoso Ltd" }

const GERMAN: Record<string, string> = {
  "Executive summary": "Zusammenfassung",
  "Document control": "Dokumentenlenkung",
  "{{matched}} of {{total}} capabilities": "{{matched}} von {{total}} Funktionen",
  "Settings present in the tenant": "Im Mandanten vorhandene Einstellungen",
  "Level {{level}} readiness": "Bereitschaft Level {{level}}",
  "Copies that match the backup": "Kopien wie in der Sicherung",
  "Remediation: by {{product}}. The setting already matches; no change is needed.": "Behebung: durch {{product}}. Die Einstellung stimmt bereits.",
}
german.known = {
  Matches: "Stimmt überein",
  "Setting configured and assigned": "Einstellung konfiguriert und zugewiesen",
  "Matches backup": "Stimmt mit Sicherung überein",
  Pass: "Erfüllt",
}

const speakGerman = () => setSpeaker((text, values) => fillText(GERMAN[text] ?? text, values), "de")
afterEach(() => setSpeaker(null))

const item: DrillItem = {
  path: "b/DeviceConfigurations/Wifi.json", folder: "DeviceConfigurations", typeLabel: "device configuration profiles", name: "Wifi", sourceId: "src", newId: "new", copyName: "[Drill] Wifi",
  restoreOutcome: "created", restoreError: null, restoredAt: "2026-11-29T10:00:05Z", verifyOutcome: "match", verifyError: null, differences: [], moreDifferences: 0, deleteOutcome: null, deleteMessage: null, deletedAt: null,
}
const drill: DrillRecord & { id: string } = {
  id: "00000000-0000-4000-8000-000000000001", status: "completed", error: null, startedAt: "2026-11-29T10:00:00.000Z", restoreStartedAt: null, restoreFinishedAt: null, verifyFinishedAt: null, finishedAt: null,
  restoreSeconds: 60, restoreReportedSeconds: 59, verifySeconds: 10, totalSeconds: 70, backupId: "backup-1", backupTakenAt: "2026-11-28T10:30:00.000Z", sourceTenantId: "t1", targetTenantId: "t1",
  appVersion: "0.6.0", plan: "pro", operator: "Admin", prefix: "[Drill]", items: [item],
}
const cisAssessment = () => {
  const saved = workspaceAssessment()
  return { ...saved, assessment: { ...saved.assessment, frameworkId: "cis-benchmarks" } }
}

describe("report PDFs in the interface language", () => {
  const cases = [
    { name: "framework comparison", build: () => generateNativeFrameworkPDF(nativeRun(), context), german: ["ZUSAMMENFASSUNG", "DOKUMENTENLENKUNG", "von 49 Funktionen", "Stimmt überein", "Einstellung konfiguriert und zugewiesen", "51 %"], english: ["EXECUTIVE SUMMARY", "DOCUMENT CONTROL", "of 49 capabilities", "Matches", "Setting configured and assigned", "51%"] },
    { name: "policy pack assessment", build: () => generateWorkspaceAssessmentPDF(cisAssessment(), context), german: ["Im Mandanten vorhandene Einstellungen", "Behebung: durch TenuVault. Die Einstellung stimmt bereits."], english: ["Settings present in the tenant", "Remediation: by TenuVault. The setting already matches; no change is needed."] },
    { name: "CIS readiness report", build: () => generateCisReadinessPDF(cisSummary(), CIS_CONTEXT), german: ["Bereitschaft Level 1", "Erfüllt"], english: ["Level 1 readiness", "Pass"] },
    { name: "recovery drill log", build: () => generateDrillPdf(drill, { exportedAt: EXPORTED_AT }), german: ["Kopien wie in der Sicherung", "Stimmt mit Sicherung überein", "23,5 h"], english: ["Copies that match the backup", "Matches backup", "23.5 h"] },
  ]
  it.each(cases)("prints the $name in German with a speaker and unchanged without", ({ build, german, english }) => {
    // The PDF text is WinAnsi; a no-break space separates a number from its percent sign.
    const read = (bytes: Uint8Array) => pdfText(bytes).replace(/\u00a0/g, " ")
    const before = build()
    for (const text of english) expect(read(before)).toContain(text)
    speakGerman()
    const translated = read(build())
    for (const text of german) expect(translated).toContain(text)
    setSpeaker(null)
    expect(Buffer.from(build()).equals(Buffer.from(before))).toBe(true)
  })

  it("keeps CIS certification statements and the CIS notice in English", () => {
    setSpeaker(() => "Übersetzt", "de")
    const squeeze = (text: string) => text.replace(/\s+/g, "")
    const text = squeeze(pdfText(generateCisReadinessPDF(cisSummary(), CIS_CONTEXT)))
    for (const statement of [CIS_CERTIFICATION_HEADLINE, CIS_NOT_CERTIFIED_NOTE, MANUAL_RECOMMENDATIONS_FALLBACK, "This report: Level 1 is not certified; Level 2 is not certified."]) expect(text).toContain(squeeze(statement))
  })

  it("never translates the CSV and JSON exports", () => {
    const run = nativeRun()
    const exports = () => [nativeExportCSV(run, context), nativeExportJSON(run, context), workspaceExportCSV(cisAssessment(), context, { layout: "table" }), workspaceExportCSV(workspaceAssessment(), context), workspaceExportJSON(workspaceAssessment(), context), workspaceHistoryJSON([workspaceAssessment()], context)]
    const before = exports()
    setSpeaker(() => "Übersetzt", "de")
    expect(exports()).toEqual(before)
  })
})

describe("CIS report sentences", () => {
  const [level] = cisSummary().levels as [CisLevelReadiness]
  const results = (["Pass", "Not assessed"] as const).flatMap(result => [0, 1, 2].map(count => Array.from({ length: count }, (_, index) => ({ id: `${result}.${index}`, title: "", level: 1 as const, result, settings: [], findingKeys: [] }))))
  const manualItems = (count: number) => Array.from({ length: count }, (_, index) => ({ ...level.manual[0]!, identifier: `M.${index}` }))

  it("read in English exactly like the sentences of the exports", () => {
    for (const product of ["TenuVault", "Fabrikam"]) {
      for (const recommendations of results) for (const manual of [0, 1, 2].map(manualItems)) for (const ids of [[], ["Pass.0"], ["Pass.0", "Pass.1"], ["Pass.0", "X"], ["Pass.0", "X", "Y"]]) {
        const input = { ...level, recommendations, manual, denominatorIdentifiers: ids, automatedIdentifiers: ids }
        expect(levelCheckLine(input, product)).toBe(levelCheckSummary(input, product))
      }
      for (const status of ["Present", "Missing", "Different", "Review"] as const) {
        const { label, reason } = findingRemediationIndication(status, product)
        expect(findingRemediationLine(status, product)).toBe(`${label}. ${reason}`)
      }
      for (const state of ["Manual", "Not assessed", "Not covered"] as ManualItemView["state"][]) expect(manualRemediationLine({ state }, product)).toBe(`Manual action. ${manualRemediation({ state }, product).reason}`)
      for (const statuses of [[], ["Unmapped"], ["Missing"], ["Review"], ["Present", "Unmapped"], ["Review", "Unmapped"]] as RecommendationResult["settings"][number]["status"][][]) {
        const settings = statuses.map((status, index) => ({ id: String(index), status, findingKeys: [] }))
        const { label, reason } = recommendationRemediation({ settings }, product)
        expect(recommendationRemediationLine({ settings }, product)).toBe(`${label}. ${reason}`)
      }
    }
    for (const rate of [null, 0, 1, 1 / 3, 0.285, 0.7255, 0.9995]) expect(rateText(rate)).toBe(formatRate(rate))
    for (const basis of ["recommendations", "settings"] as const) {
      expect(levelHeadlineText(2, basis)).toBe(`Level 2 ${headlineLabel(basis).toLowerCase()}`)
      for (const exclusions of [0, 1, 2]) for (const adjusted of [null, 0.5, 0.75]) {
        const head = { basis, rate: 0.5, adjusted, exclusions }
        expect(exclusionsLine(head)).toBe(exclusionsText(head))
      }
    }
    for (const [present, presentInUnassigned] of [[1, 1], [3, 0], [3, null]] as const) expect(unassignedLine({ present, presentInUnassigned })).toBe(unassignedText({ present, presentInUnassigned }))
    for (const change of [{}, { denominator: null }, { denominator: null, denominatorIdentifiers: ["1"] }, { coverage: null }, { enumerated: 0, assessedAutomated: 0 }, { coverageSource: "breakout-proxy" as const }]) {
      const input = { ...level, ...change }
      expect(coverageLine(input)).toBe(coverageStatement(input))
    }
  })

  it("names the tool in the usage notice of a comparison like the notice of the window", () => {
    expect(frameworkUsageNotice("TenuVault")).toBe(FRAMEWORK_USAGE_NOTICE)
  })
})
