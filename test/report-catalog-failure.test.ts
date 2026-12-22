import { expect, it, vi } from "vitest"

vi.mock("../src/main/pdf-branding", () => ({ pdfBrandingFor: async () => null }))
// A damaged installation: the German catalog is missing.
vi.mock("../src/renderer/locales/de.json", () => { throw new Error("Cannot find module") })
import { setMainLanguage } from "../src/main/language"
import { prepareOibReportFile } from "../src/main/report-export"
import { say } from "../src/shared/localize"
import { oibComparisonReport } from "./pdf-report-fixtures"

it("still prints a report and keeps the current language when a catalog cannot be loaded", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  const print = vi.fn(async (_html: string) => new Uint8Array(Buffer.from("%PDF-1.4\n%%EOF")))
  await expect(setMainLanguage("de")).rejects.toThrow()
  expect(say("Contents")).toBe("Contents")
  await prepareOibReportFile({ ...oibComparisonReport(), language: "de" }, "Report", print)
  expect(print).toHaveBeenCalledOnce()
  expect(print.mock.calls[0]![0]).toContain('<html lang="en">')
  expect(warn).toHaveBeenCalled()
  warn.mockRestore()
})
