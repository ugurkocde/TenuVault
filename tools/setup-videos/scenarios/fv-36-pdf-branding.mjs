import { setTimeout as delay } from "node:timers/promises"
export { loadPdfBrandingFixture as loadFixture } from "../lib/fixtures/pdf-branding.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const card = "#settings-branding > div"
const preview = 'figure[aria-label="Report cover preview"]'
const savedToast = "PDF branding saved. New PDF exports of Pro and MSP tenants use it."

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 28) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-36",
  slug: "fv-36-pdf-branding",
  title: "Brand your PDF reports",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "pdf-branding",
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["upload-logo", "choose-colors", "save-branding"],
  },
  sourceAnchors: [
    "src/renderer/components/PdfBrandingSettings.tsx",
    "src/shared/pdf/theme.ts",
    "src/renderer/pages/SettingsPage.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Brand your PDF reports",
    subtitleLines: ["Put your company name, logo and colors on every PDF report."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Branded reports, fully white label",
    subtitleLines: ["New PDF exports of Pro and MSP tenants use the saved branding."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-branding", chapter: "PDF branding",
      caption: "In Settings, open PDF branding. The cover preview beside the fields shows the default design.",
      action: "Show the empty branding form and the default cover preview.",
      ready: ready(`${card} ${preview}:has-text("Your company")`), focus: focus("branding-card", card),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "company-name", chapter: "Company name",
      caption: "Enter the company name. It replaces TenuVault on the cover and in the footer.",
      action: "Type the company name and watch the cover preview update.",
      ready: ready(`${card} input[placeholder="Fabrikam Security Services"]`), focus: focus("company-name", card),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "upload-logo", chapter: "Upload a logo",
      caption: "Upload a PNG or JPEG logo. It appears top left on the cover instead of the TenuVault mark.",
      action: "Upload the company logo and show it on the cover preview.",
      ready: ready(`${card} ${preview} img[alt="Logo"]`), focus: focus("logo-upload", card),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "choose-colors", chapter: "Brand colors",
      caption: "Set the primary and accent colors as hex values. The cover band and highlights follow them.",
      action: "Type the primary and accent colors and show the recolored preview.",
      ready: ready(`${card} input[aria-label="Primary color picker"]`), focus: focus("brand-colors", card),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "document-control", chapter: "Document control and footer",
      caption: "Add who prepared the report and its classification. Footer text replaces the footer on every page.",
      action: "Fill in Prepared by, Classification and Footer text.",
      ready: ready(`${card} input[placeholder="Name or team"]`), focus: focus("document-control", card),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "save-branding", chapter: "Save branding",
      caption: "Save branding. New PDF exports use it, and Reset to TenuVault design brings back the default.",
      action: "Save the branding and show the confirmation.",
      ready: { text: savedToast, timeoutMs: 12_000, dismissHover: true }, focus: focus("save-branding", "body", 0),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-colors",
}

/** A fictional wordmark, drawn in the renderer so no image file ships with the scenario. @param {import("playwright").Page} page */
async function contosoLogo(page) {
  const dataUrl = await page.evaluate(async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="120" viewBox="0 0 480 120">
      <rect x="8" y="14" width="92" height="92" rx="22" fill="#0F3D5E"/>
      <path d="M78 44a26 26 0 1 0 0 32" fill="none" stroke="#2BB673" stroke-width="12" stroke-linecap="round"/>
      <text x="120" y="80" font-family="DejaVu Sans, sans-serif" font-size="54" font-weight="700" fill="#0F3D5E">Contoso</text>
    </svg>`
    const image = new Image()
    image.src = "data:image/svg+xml;base64," + btoa(svg)
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = 480
    canvas.height = 120
    const context = canvas.getContext("2d")
    if (!context) throw new Error("No canvas context.")
    context.drawImage(image, 0, 0)
    return canvas.toDataURL("image/png")
  })
  return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64")
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const branding = page.locator(card)
  const cover = branding.locator(preview)
  /** @param {import("playwright").Locator} field @param {string} text @param {string} note */
  const type = async (field, text, note) => {
    await click(field, note)
    await field.fill("")
    await field.pressSequentially(text, { delay: 70 })
  }

  await step("open-branding", undefined, async () => {
    await observe()
    await delay(7000)
  })

  await step("company-name", undefined, async () => {
    await type(branding.getByPlaceholder("Fabrikam Security Services"), "Contoso Ltd", "Enter the company name")
    await cover.getByText("Contoso Ltd", { exact: true }).first().waitFor()
    await observe()
    await delay(5500)
  })

  const logo = await contosoLogo(page)
  await step("upload-logo", async () => {
    const chooser = page.waitForEvent("filechooser")
    await click(branding.getByRole("button", { name: "Upload logo", exact: true }), "Upload the company logo")
    await (await chooser).setFiles({ name: "contoso-logo.png", mimeType: "image/png", buffer: logo })
  }, async () => {
    await branding.getByRole("button", { name: "Replace logo", exact: true }).waitFor()
    await observe()
    await delay(7000)
  })

  await step("choose-colors", undefined, async () => {
    const primary = branding.locator('div:has(> label:text-is("Primary color")) input:not([type="color"])')
    const accent = branding.locator('div:has(> label:text-is("Accent color")) input:not([type="color"])')
    await type(primary, "#0F3D5E", "Set the primary color")
    await delay(1500)
    await type(accent, "#2BB673", "Set the accent color")
    await observe()
    await delay(5500)
  })

  await step("document-control", undefined, async () => {
    await type(branding.getByPlaceholder("Name or team"), "Contoso IT Security", "Enter who prepared the report")
    await type(branding.getByPlaceholder("Confidential"), "Confidential", "Enter the classification")
    await type(branding.getByPlaceholder("Defaults to the company name"), "Contoso Ltd, internal use", "Enter the footer text")
    await cover.getByText("Contoso Ltd, internal use", { exact: true }).waitFor()
    await observe()
    await delay(4500)
  })

  await step("save-branding", () => click(branding.getByRole("button", { name: "Save branding", exact: true }), "Save the branding"), async () => {
    await branding.getByRole("button", { name: "Reset to TenuVault design", exact: true }).and(page.locator(":not([disabled])")).waitFor()
    await observe()
    await delay(3800)
  })
}
