import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assignmentTargetText, collectionErrorText, complianceText, controlTitleText, expectedText } from "../../src/renderer/lib/compliance-text"
import { decimalText, durationText, elapsedText, sizeText } from "../../src/renderer/lib/duration"
import { i18n } from "../../src/renderer/lib/i18n"
import { scriptWithHeader } from "../../src/renderer/lib/script-header"
import { auditActorText, auditEventText, auditRateText, auditReasonText, auditResourceName, auditResultText } from "../../src/portal/lib/audit-text"
import { AuditEventType, AuditResult } from "../../src/portal/lib/audit/types"
import { backupDuration } from "../../src/portal/lib/backup-job-display"

const german = {
  common: { sizeInMb: "{{size}} MB (de)" },
  audit: { eventBackupCompleted: "Sicherung abgeschlossen", reasonWriteFailed: "Schreiben fehlgeschlagen", success: "Erfolg" },
  frameworks: { atLeastValue: "Mindestens {{value}}", valueAlternativeValue: "{{first}}; alternativ: {{second}}", groupTarget: "Gruppe: {{value}}", endpointEvidenceMappingId: "Endpunktnachweis {{id}}" },
}

describe("window text", () => {
  beforeEach(() => {
    i18n.addResourceBundle("de", "translation", german, true, true)
    void i18n.changeLanguage("en")
  })
  afterEach(() => void i18n.changeLanguage("en"))

  it("keeps durations and sizes in English exactly as before", () => {
    expect(durationText({ hour: 3, minute: 50 })).toBe("3h 50m")
    expect(durationText({ day: 2, hour: 3 })).toBe("2d 3h")
    expect(durationText({ hour: 0, minute: 0 })).toBe("0h 0m")
    expect([elapsedText(5), elapsedText(247), elapsedText(6000)]).toEqual(["5s", "4m 7s", "100m 0s"])
    expect([backupDuration(0), backupDuration(3600), backupDuration(3605), backupDuration("1m 2s")]).toEqual(["0s", "1h", "1h 5s", "1m 2s"])
    expect([sizeText(0), sizeText(512), sizeText(1536), sizeText(23_592_960)]).toEqual(["0 KB", "512 B", "1.5 KB", "23 MB"])
    expect(decimalText(1.25, 1)).toBe("1.3")
  })

  it("follows the interface language for durations and sizes", () => {
    void i18n.changeLanguage("de")
    expect(durationText({ hour: 3, minute: 50 })).toBe(["hour", "minute"].map((unit, index) => new Intl.NumberFormat("de", { style: "unit", unit, unitDisplay: "narrow" }).format([3, 50][index]!)).join(" "))
    expect(sizeText(1.5 * 1024 ** 2)).toBe("1,5 MB (de)")
  })

  it("shows audit records in the interface language and keeps names", () => {
    const entry = { action: "Download backup", resource: { type: "policy" as const, id: "1", name: "Berlin policy" } }
    expect(auditEventText(AuditEventType.BACKUP_COMPLETED)).toBe("BACKUP COMPLETED")
    expect([auditResultText(AuditResult.SUCCESS), auditReasonText("WRITE_FAILED"), auditRateText("98.50%")]).toEqual(["SUCCESS", "write failed", "98.50%"])
    void i18n.changeLanguage("de")
    expect(auditEventText(AuditEventType.BACKUP_COMPLETED)).toBe("SICHERUNG ABGESCHLOSSEN")
    expect([auditResultText(AuditResult.SUCCESS), auditReasonText("WRITE_FAILED")]).toEqual(["ERFOLG", "Schreiben fehlgeschlagen"])
    expect(auditRateText("98.50%")).toMatch(/^98,50\s%$/)
    const actor = (name: string, id: string, email = "", producer?: "backup-reader") => auditActorText({ user: { id, email, name }, ...(producer && { job: { producer } as never }) })
    expect(actor("Berlin Admin", "a", "berlin@contoso.com")).toBe("Berlin Admin")
    expect(actor("Unknown user", "unknown", "unknown")).not.toBe("Unknown user")
    expect(actor("Backup Reader service principal", "a", "", "backup-reader")).not.toBe("Backup Reader service principal")
    // An administrator can be called like an actor of TenuVault, also in a record without an email.
    for (const name of ["Unknown user", "System", "Backup Reader service principal"]) expect(actor(name, "11111111-1111-4111-8111-111111111111")).toBe(name)
    expect(auditResourceName(entry)).toBe("Berlin policy")
    expect(auditResourceName({ ...entry, resource: { ...entry.resource, name: entry.action } })).not.toBe("Download backup")
  })

  it("shows comparison text in the interface language and keeps values and names", () => {
    const expected = '"block"; alternative: At least 3'
    const limitation = "settingsCatalog: incomplete. Berlin policy: Graph said no."
    expect([expectedText(expected), complianceText(limitation), collectionErrorText("X: incomplete assignments"), controlTitleText("Endpoint evidence mapping 8.1"), assignmentTargetText("Group: Berlin")])
      .toEqual([expected, limitation, "X: incomplete assignments", "Endpoint evidence mapping 8.1", "Group: Berlin"])
    void i18n.changeLanguage("de")
    expect(expectedText(expected)).toBe('"block"; alternativ: Mindestens 3')
    expect(assignmentTargetText("Group: Berlin")).toBe("Gruppe: Berlin")
    expect([controlTitleText("Endpoint evidence mapping 8.1"), controlTitleText("Boundary Protection")]).toEqual(["Endpunktnachweis 8.1", "Boundary Protection"])
    expect(complianceText(limitation)).toMatch(/^Einstellungskatalog: .*Berlin policy: Graph said no\.$/)
  })

  it("keeps every script comment on one line", () => {
    expect(scriptWithHeader(["Guide: x", "two\nlines"], "Get-Date")).toBe("# Guide: x\n# two lines\n\nGet-Date")
  })
})
