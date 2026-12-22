import { afterEach, describe, expect, it, vi } from "vitest"
import type { LoadedPlatform } from "../src/renderer/components/oib/common"
import { comparisonCsv, comparisonReport } from "../src/renderer/components/oib/ExistingDeployment"
import { validationReport } from "../src/renderer/components/oib/PolicyValidation"
import { i18n, setLanguage } from "../src/renderer/lib/i18n"
import { reportEmail } from "../src/main/features/reports"
import { appDetailsHtml } from "../src/shared/app-sources/details-report"
import type { IntuneAppDetails } from "../src/shared/app-sources/types"
import type { DriftResult } from "../src/shared/intune/drift"
import { fillText, setSpeaker } from "../src/shared/localize"
import { parseReportPayload, type ReportPayload } from "../src/shared/oib/report"
import { buildOibReport } from "../src/shared/oib/report-html"
import { auditNoteText, buildChangeReport, changeReportJson, changeReportMarkdown, type ChangeReport, type ReportAudit, type ReportOptions } from "../src/shared/reports/change-report"
import { buildChangeReportDocument } from "../src/shared/reports/change-report-html"
import fixture from "./fixtures/reports/ordinary-report-input.json"
import { EXPORTED_AT, TENANT_ID, oibComparisonReport, oibValidationReport } from "./pdf-report-fixtures"

vi.mock("../src/renderer/lib/bridge", () => ({ bridge: {} }))

/** A translator that marks what it was asked for, so that text without marks was not translated. */
const speakGerman = () => setSpeaker((text, values) => `\u00ab${fillText(text === "Page {{page}} of {{pages}}" ? "Seite {{page}} von {{pages}}" : text, values)}\u00bb`, "de")
afterEach(async () => {
  await i18n.changeLanguage("en")
  setSpeaker(null)
})

const visible = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, "\n").replace(/&#39;/g, "'").replace(/&amp;/g, "&")
const lines = (html: string) => visible(html).split("\n").map((line) => line.trim()).filter(Boolean)
const pills = (html: string) => [...html.matchAll(/<span class="pill tone-([a-z]+)">(?:<svg[\s\S]*?<\/svg>)?([^<]*)</g)].map(([, tone, label]) => [tone, label])

describe("OpenIntuneBaseline report", () => {
  const build = (payload: unknown) => buildOibReport(parseReportPayload(payload), { exportedAt: EXPORTED_AT }).html

  it("translates everything it adds to the payload", () => {
    const payload = oibComparisonReport()
    const english = build(payload)
    expect(english).toContain('<html lang="en">')
    expect(english).toContain('@bottom-right { content: "Page " counter(page) " of " counter(pages);')
    speakGerman()
    const german = build(payload)
    expect(german).toContain('<html lang="de">')
    expect(german).toContain('@bottom-right { content: "\\ab Seite " counter(page) " von " counter(pages) "\\bb ";')
    // What has no mark came with the payload, or is the product name or a date.
    const sent = [payload.title, payload.eyebrow, payload.subtitle, payload.attribution, ...payload.meta.flat(), ...payload.summary.flat(), ...payload.sections.flatMap((section) => [section.heading, "note" in section ? section.note : "", ...section.columns, ...section.rows.flat()]), TENANT_ID, "TenuVault", "14. Okt. 2026, 09:30 UTC"].map(String).filter((value) => /[A-Za-z]{2}/.test(value)).sort((a, b) => b.length - a.length)
    const untranslated = lines(german.replaceAll("\n", " ")).map((line) => sent.reduce((rest, value) => rest.replaceAll(value.replaceAll("\n", " "), ""), line.replace(/\u00ab[^\u00bb]*\u00bb/g, "")))
    expect(untranslated.filter((line) => /[A-Za-z]{2}/.test(line))).toEqual([])
    expect(german).toContain("14\u00a0%")
    setSpeaker(null)
    expect(build(payload)).toBe(english)
  })

  it("takes the status colours from the payload in every language, and from English words in old payloads", () => {
    const old = oibValidationReport()
    const rows = [["Fenster", "A", "B", "Abweichung erkannt", "Accepted"], ["Fenster", "A", "B", "Stimmt \u00fcberein", ""]]
    const translated: ReportPayload = {
      tenantId: TENANT_ID, tenantName: "Contoso Ltd", title: "Pr\u00fcfung", meta: [["Umfang", "Alles"]],
      summary: [["Stimmt \u00fcberein", "1"], ["Abweichung erkannt", "3"]], summaryTones: ["good", "different"],
      sections: [{ heading: "Fehlt", tone: "missing", columns: ["a", "b", "c", "d", "e"], rows, status: { column: 3, tones: ["different", "good"] } }],
    }
    const html = build(translated)
    // A value that only reads like a status is not one when the payload names the status column.
    expect(pills(html)).toEqual([["warn", "Abweichung erkannt"], ["good", "Stimmt \u00fcberein"]])
    expect(html).toContain('<p class="donut-value">25%</p>')
    expect(html).toContain('<p class="tenant-name">Contoso Ltd</p>')
    expect(html).toMatch(/<h2 class="title"><svg[\s\S]*?<\/svg>Fehlt<\/h2>/)
    expect(pills(build(old))).toContainEqual(["warn", "Drift detected"])

    for (const bad of [{ summaryTones: ["good"] }, { summaryTones: ["good", "red"] }, { sections: [{ ...translated.sections[0]!, tone: "red" }] }, { sections: [{ ...translated.sections[0]!, status: { column: 5, tones: ["good", "good"] } }] }, { sections: [{ ...translated.sections[0]!, status: { column: 3, tones: ["good"] } }] }])
      expect(() => parseReportPayload({ ...translated, ...bad })).toThrow("The report could not be prepared")
  })
})

describe("OpenIntuneBaseline report payloads", () => {
  const accepted = { id: "1", acceptedAt: "2026-10-01T08:00:00.000Z", reason: "Pilot" }
  const validation = [
    { platform: "windows", source: "a", name: "Defender", folder: "SettingsCatalog", tenantPolicyId: "1", tenantPolicyName: "Contoso Defender", status: "drifted", result: { totalOib: 4, matched: 1, mismatches: [{ settingDefinitionId: "s1", label: "Scan", path: "Daily", oibValue: "1", tenantValue: "2" }], oibOnly: [{ settingDefinitionId: "s2", label: "Cloud" }], tenantOnly: [{ settingDefinitionId: "s3", label: "Extra", tenantValue: "on", accepted }] } },
    { platform: "windows", source: "b", name: "Edge", folder: "SettingsCatalog", tenantPolicyId: "2", tenantPolicyName: "Contoso Edge", status: "compliant", result: { totalOib: 3, matched: 3, mismatches: [], oibOnly: [], tenantOnly: [] } },
    { platform: "windows", source: "c", name: "Update", folder: "SettingsCatalog", tenantPolicyId: "3", tenantPolicyName: "Contoso Update", status: "error", error: "Boom" },
  ] as unknown as Parameters<typeof validationReport>[0]
  const loaded = [{
    catalog: { platform: "windows", tag: "windows-v3.8", version: "3.8", policies: [{ source: "a", name: "Defender", policyType: "SettingsCatalog", folder: "SettingsCatalog" }, { source: "b", name: "Edge", policyType: "SettingsCatalog", folder: "SettingsCatalog" }] },
    comparison: { comparedAt: "2026-10-14T08:45:00.000Z", tenantPolicyCount: 9, matches: [
      { source: "a", status: "outdated", method: "name", tenant: { id: "1", name: "Contoso Defender" }, tenantVersion: "3.6", oibVersion: "3.8", legacy: [{ id: "9", name: "Old" }] },
      { source: "b", status: "missing", legacy: [] },
    ], deprecated: [{ tenant: { name: "Gone" }, replacements: [{ name: "New", deployed: true }] }] },
  }] as unknown as LoadedPlatform[]
  const validated = () => validationReport(validation, TENANT_ID, "Contoso Ltd", "OIB v3.8", "2026-10-14T09:02:00.000Z")
  const compared = () => comparisonReport(loaded, TENANT_ID, "Contoso Ltd")

  it("translates the note about an unread name, but not a policy with that name", () => {
    const note = "Name not read (the policy could not be opened)"
    setLanguage("de")
    try {
      const rows = (nameUnread?: boolean) => JSON.stringify(validationReport([{ ...validation[1]!, tenantPolicyName: note, nameUnread }], TENANT_ID, "Contoso Ltd", "ref", "2026-10-14T08:45:00.000Z").sections)
      expect(rows()).toContain(note)
      expect(rows(true)).not.toContain(note)
    } finally {
      setLanguage("en")
    }
  })

  it("writes the same comparison CSV in every language", () => {
    const english = comparisonCsv(loaded)
    expect(english).toBe([
      '"Status","Platform","Type","OIB policy","Tenant policy","Versions","Match","Acceptance"',
      '"Update available","Windows","Settings Catalog","Defender","Contoso Defender","tenant v3.6, OIB v3.8","Name",""',
      '"New policy","Windows","Settings Catalog","Edge","","","",""',
    ].join("\r\n"))
    try {
      for (const language of ["de", "fr", "es", "nl", "tr"] as const) {
        setLanguage(language)
        expect(comparisonReport(loaded, TENANT_ID, "Contoso Ltd").sections[1]!.heading).not.toBe("Update available")
        expect(comparisonCsv(loaded)).toBe(english)
      }
    } finally {
      setLanguage("en")
    }
  })

  it("keeps the English texts", () => {
    expect(validated()).toMatchObject({
      title: "OpenIntuneBaseline policy validation", eyebrow: "OpenIntuneBaseline validation",
      meta: [["Validated", "2026-10-14 09:02 UTC"], ["Policies", "3"], ["Scope", "Setting-level comparison of matched policies. Read-only: nothing was changed in the tenant."]],
      summary: [["Match the baseline", "1"], ["Accepted", "0"], ["Drift detected", "1"], ["Not validated", "0"], ["Errors", "1"]],
      sections: [
        { heading: "Summary", columns: ["Platform", "OIB policy", "Tenant policy", "Status", "Settings matched"], rows: [["Windows", "Defender", "Contoso Defender", "Drift detected", "1 of 4"], ["Windows", "Edge", "Contoso Edge", "Matches the baseline", "3 of 3"], ["Windows", "Update", "Contoso Update", "Validation error", ""]] },
        { heading: "Defender", note: "Tenant policy: Contoso Defender", columns: ["Deviation", "Setting", "OIB value", "Tenant value", "Acceptance"], rows: [["Value mismatch", "Scan (Daily)", "1", "2", ""], ["Missing in tenant", "Cloud", "(configured)", "(not set)", ""], ["Accepted", "Extra", "(not set)", "on", "Pilot \u00b7 2026-10-01T08:00:00.000Z"]] },
        { heading: "Update", rows: [["Error", "", "", "Boom", ""]] },
      ],
    })
    const comparison = compared()
    expect(comparison).toMatchObject({
      title: "OpenIntuneBaseline deployment comparison", eyebrow: "OpenIntuneBaseline comparison",
      meta: [["Compared", "2026-10-14 08:45 UTC"], ["Tenant policies read", "9"], ["Matching", "OIBID in the policy description, then policy name without version. Settings are not compared; see Policy Validation."]],
      summary: [["Accepted", "0"], ["Update available", "1"], ["New policy", "1"], ["Ambiguous match", "0"], ["Newer than OIB", "0"], ["Up to date", "0"]],
    })
    expect(comparison.sections[1]).toMatchObject({ heading: "Update available", columns: ["Platform", "Type", "OIB policy", "Tenant policy", "Versions", "Match", "Acceptance"] })
    expect(comparison.sections[1]!.rows[0]!.slice(2)).toEqual(["Defender", "Contoso Defender", "tenant v3.6, OIB v3.8", "Name", ""])
    expect(comparison.sections.slice(-2)).toMatchObject([
      { heading: "Other copies still deployed", note: "Older versions or extra copies next to the matched policy. They keep applying until removed.", columns: ["OIB policy", "Other copy in the tenant"], rows: [["Defender", "Old (9)"]] },
      { heading: "Deprecated policies in the tenant", columns: ["Tenant policy", "Replacement"], rows: [["Gone", "New (deployed)"]] },
    ])
  })

  it("translates labels, keeps names and gives every status its tone", async () => {
    const tones = (report: ReportPayload) => [report.summaryTones, report.sections.map((section) => [section.tone, section.status])]
    const english = [validated(), compared()].map(tones)
    await i18n.changeLanguage("de")
    const german = [validated(), compared()]
    expect(german.map(tones)).toEqual(english)
    expect(german[0]!.summary![2]).toEqual(["Drift erkannt", "1"])
    expect(german[0]!.meta[0]![1]).toBe("14. Okt. 2026, 09:02 UTC")
    expect(german[0]!.sections[0]!.rows[0]).toEqual(["Windows", "Defender", "Contoso Defender", "Drift erkannt", expect.any(String)])
    expect(german[1]!.sections[1]!.heading).toBe("Update verf\u00fcgbar")
    for (const report of german) {
      expect(parseReportPayload(report)).toEqual(report)
      expect(report.attribution).toBe("OpenIntuneBaseline content: SkipToTheEndpoint and contributors, GPL-3.0.")
    }
    expect(pills(buildOibReport(parseReportPayload(german[0]), { exportedAt: EXPORTED_AT }).html).map(([tone]) => tone)).toEqual(["warn", "good", "conflict", "warn", "bad", "good", "conflict"])
  })
})

describe("change report", () => {
  const input = (options: Partial<ReportOptions> = {}): [DriftResult, ReportAudit, ReportOptions] =>
    [{ ...fixture.drift, warnings: [{ file: "policy.json", backup: "older", message: "unreadable" }] } as DriftResult, { changes: fixture.changes } as ReportAudit, { ...fixture.options, ...options } as ReportOptions]
  const report = (): ChangeReport => buildChangeReport(...input())

  it("prints in the interface language and stores, emails and writes Markdown and JSON in English", () => {
    const stored = report()
    const english = { html: buildChangeReportDocument(stored).html, markdown: changeReportMarkdown(stored), json: changeReportJson(stored), email: reportEmail({ report: stored }, null) }
    speakGerman()
    const { html } = buildChangeReportDocument(stored)
    expect(html).toContain('<html lang="de">')
    expect(html).toContain('content: "\\ab Seite " counter(page) " von " counter(pages) "\\bb "')
    for (const text of ["Change report", "Tenant", "Generated", "With audit events", "Added", "Deleted", "Setting", "Before", "After", "Not compared"]) expect(lines(html).some((line) => line.startsWith(`\u00ab${text}\u00bb`)), text).toBe(true)
    // The names in the report stay as they are.
    for (const item of stored.items.filter((entry) => !/[<>&\n]/.test(entry.name))) expect(lines(html)).toContain(item.name)
    expect(changeReportMarkdown(stored)).toBe(english.markdown)
    expect(changeReportJson(stored)).toBe(english.json)
    expect(reportEmail({ report: stored }, null)).toEqual(english.email)
    setSpeaker(null)
    expect(buildChangeReportDocument(stored).html).toBe(english.html)
  })

  it("translates every note the audit log read can leave", () => {
    const notes = [
      "Microsoft Graph returned 403 for the Intune audit log. Your account needs an Intune role that can read audit logs.",
      "Conditional Access changes have no actors: reading the Entra audit log needs the delegated AuditLog.Read.All permission and a role such as Security Reader.",
      "Entra keeps Conditional Access audit events only since 2026-10-30, so earlier Conditional Access changes have no actors.",
      "The Intune audit log was not read to the end of this window, so some changes may have no actors.",
      "The Intune audit log could not be read: Microsoft Graph throttled the request (429). Generate the report again in a few minutes.",
      "The Conditional Access audit log could not be read: Microsoft Graph returned 500. The events read before that are kept, but some changes may have no actors.",
      "The Intune audit log could not be read: socket hang up. The events read before that are kept, but some changes may have no actors.",
      "The audit log could not be read: sign in again",
      "The audit log could not be read.",
      "Microsoft Graph returned 500.",
    ]
    const all = [...notes, `${notes[3]} ${notes[1]}`]
    expect(all.map(auditNoteText)).toEqual(all)
    speakGerman()
    for (const note of all) {
      // Every sentence is inside marks; only the value of a note may be in another language.
      expect(auditNoteText(note), note).toMatch(/^(?:\u00ab.+\u00bb ?)+$/)
      if (!note.includes("2026")) expect(auditNoteText(note).replace(/[\u00ab\u00bb]/g, "")).toBe(note)
    }
    expect(auditNoteText(notes[2]!)).toContain("since 30. Okt. 2026,")
  })
})

it("prints app details in the interface language", () => {
  const app = { id: "1", name: "Finance", publisher: "Contoso", version: null, icon: null, modifiedAt: "2026-10-14T08:45:00Z", installContext: "system", description: "", createdAt: null, fileName: "setup.intunewin", packageBytes: null, installCommand: "setup.exe", uninstallCommand: null, restartBehavior: null, maxRunTimeMinutes: null, scripts: [{ id: "s", name: "Detect.ps1", kind: "detection", content: null }], scriptWarning: null, assignments: [], assignmentWarning: null, rules: [] } as unknown as IntuneAppDetails
  const english = appDetailsHtml(app)
  expect(lines(english)).toEqual(expect.arrayContaining(["Intune Win32 app details \u00b7 TenuVault", "Publisher", "2026-10-14T08:45:00Z", "Not specified", "Not provided", "Detect.ps1 (detection)", "Content not available", "No assignments returned."]))
  speakGerman()
  const german = appDetailsHtml(app)
  expect(german).toContain('<html lang="de">')
  expect(lines(german)).toEqual(expect.arrayContaining(["\u00abIntune Win32 app details\u00bb \u00b7 TenuVault", "\u00abPublisher\u00bb", "Contoso", "14. Okt. 2026, 08:45 UTC", "\u00abNot specified\u00bb", "Detect.ps1 (\u00abdetection\u00bb)", "setup.exe"]))
  setSpeaker(null)
  expect(appDetailsHtml(app)).toBe(english)
  // English keeps the values of Microsoft Graph, other languages name them.
  const assigned = { ...app, assignments: [{ intent: "required", target: "allDevicesAssignmentTarget", groupId: null }, { intent: "available", target: "groupAssignmentTarget", groupId: "g1" }] } as unknown as IntuneAppDetails
  expect(lines(appDetailsHtml(assigned))).toEqual(expect.arrayContaining(["required \u00b7 allDevicesAssignmentTarget", "available \u00b7 groupAssignmentTarget \u00b7 g1"]))
  speakGerman()
  expect(lines(appDetailsHtml(assigned))).toEqual(expect.arrayContaining(["\u00abRequired\u00bb \u00b7 \u00abAll devices\u00bb", "\u00abAvailable\u00bb \u00b7 \u00abIncluded group\u00bb \u00b7 g1"]))
})
