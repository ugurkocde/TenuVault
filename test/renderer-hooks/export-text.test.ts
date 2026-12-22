import { expect, it } from "vitest"
import { buildDeviations, shownReason } from "../../src/renderer/features/governance/model"
import { setLanguage } from "../../src/renderer/lib/i18n"

it("keeps a readable English reason in exported deviations and translates only that default on screen", () => {
  setLanguage("de")
  try {
    const finding = (id: string, status: string, note?: string) => ({ id, status, title: id, settings: [], policies: [], review: { by: "admin@contoso.com", note } })
    const entries = buildDeviations({ customizations: [], adoptions: [], findings: [finding("a", "acknowledged"), finding("b", "false-positive"), finding("c", "acknowledged", "Security")] } as never)
    const reasons = Object.fromEntries(entries.map((entry) => [entry.id, entry.reason]))
    expect(reasons).toEqual({ "hygiene:a": "Acknowledged", "hygiene:b": "Marked as false positive", "hygiene:c": "Security" })
    expect(shownReason(reasons["hygiene:a"]!)).toBe("Bestätigt")
    expect(shownReason("Security")).toBe("Security")
  } finally {
    setLanguage("system")
    localStorage.removeItem("tenuvault.language")
  }
})
