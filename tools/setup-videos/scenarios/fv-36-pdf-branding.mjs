import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadPdfBrandingFixture as loadFixture } from "../lib/fixtures/pdf-branding.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const company = "#settings-branding div:has(> label:text-is(\"Company name\"))"
const logo = "#settings-branding div:has(> img[alt=\"Current logo\"])"
const colors = "#settings-branding div:has(> div > label:text-is(\"Primary color\"))"
const metadata = "#settings-branding div:has(> div > label:text-is(\"Classification\"))"
const preview = "figure[aria-label=\"Report cover preview\"]"
const save = "#settings-branding div:has(> button:text-is(\"Save branding\"))"

const editedFooter = preview + ' :text-is("Contoso Demo · Internal review")'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-36",
  slug: "fv-36-pdf-branding",
  title: "Preview white-label PDF branding",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "pdf-branding",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/PdfBrandingSettings.tsx",
    "src/shared/pdf/theme.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated PDF branding",
    transcriptLine: "The company mark, branding preferences, and report cover are simulated. No report was exported and nothing was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Preview white-label PDF branding",
    subtitleLines: ["Set a company identity and preview how it looks on a report cover."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review the cover before saving",
    subtitleLines: ["Check the logo, colors, and footer on the cover before exporting a branded report."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "identify-company", chapter: "Company identity",
      caption: "Open PDF branding in Settings. On Pro and MSP, the company identity applies to supported PDF reports for those tenants.",
      action: "Show the company field with a fictional name.",
      ready: ready(logo),
      focus: { id: "identify-company-focus", selector: company, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-logo", chapter: "Company logo",
      caption: "Upload a PNG or JPEG up to 1 MB. This demo shows a fictional mark already in the preview, with the Replace logo control beside it.",
      action: "Show the preloaded fictional vector mark and the logo controls.",
      ready: ready(logo),
      focus: { id: "inspect-logo-focus", selector: logo, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-palette", chapter: "Primary and accent colors",
      caption: "The primary color sets the cover band. The accent colors elements such as the chart. Use the picker or enter a six-digit hex value.",
      action: "Show the populated theme color fields.",
      ready: ready(colors),
      focus: { id: "review-palette-focus", selector: colors, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "draft-report-labels", chapter: "Report labels",
      caption: "Set who prepared the report, its classification, and a footer. The footer updates in the cover preview as you type.",
      action: "Edit the draft footer and classification.",
      ready: ready(metadata),
      focus: { id: "draft-report-labels-focus", selector: metadata, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-cover-preview", chapter: "Live cover preview",
      caption: "Check the logo against the primary band and read the draft footer. The cover mockup gives you a quick check before saving.",
      action: "Show the updated cover preview and wait for the edited footer.",
      ready: ready(editedFooter),
      focus: { id: "inspect-cover-preview-focus", selector: preview, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-save-controls", chapter: "Save or reset",
      caption: "Save branding applies the draft to supported reports. Reset to TenuVault design restores the default look.",
      action: "Show the Save and Reset controls without using them.",
      ready: ready(save),
      focus: { id: "review-save-controls-focus", selector: save, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "inspect-cover-preview",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step }) {
  await step("identify-company", undefined, () => holdView(page, company))
  await step("inspect-logo", undefined, () => holdView(page, logo))
  await step("review-palette", undefined, () => holdView(page, colors))
  await step("draft-report-labels", async () => {
    await page.getByLabel("Classification", { exact: true }).fill("Internal review")
    await page.getByLabel("Footer text", { exact: true }).fill("Contoso Demo · Internal review")
  }, () => holdView(page, metadata))
  await step("inspect-cover-preview", undefined, () => holdView(page, preview))
  await step("review-save-controls", undefined, () => holdView(page, save))
}
