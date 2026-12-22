import { customizeSettingsPanels, extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/**
 * PDF branding on a Pro tenant: nothing saved at first, and Save keeps the
 * branding in memory for this run. Reset is not called.
 * @param {FixtureHandlers} handlers
 */
function customizePdfBranding({ ipcHandlers }) {
  /** @type {Record<string, unknown> | null} */
  let branding = null
  ipcHandlers["pdfBranding:get"] = () => ({ branding })
  ipcHandlers["pdfBranding:set"] = value => {
    const next = /** @type {Record<string, unknown>} */ (value)
    const colors = /** @type {{ primary?: unknown, accent?: unknown } | undefined} */ (next?.colors)
    const logo = /** @type {{ dataUrl?: unknown } | undefined} */ (next?.logo)
    if (!next || typeof next !== "object" || next.companyName !== "Contoso Ltd"
      || typeof colors?.primary !== "string" || !/^#[0-9A-F]{6}$/.test(colors.primary)
      || typeof colors.accent !== "string" || !/^#[0-9A-F]{6}$/.test(colors.accent)
      || typeof logo?.dataUrl !== "string" || !logo.dataUrl.startsWith("data:image/png;base64,")) {
      throw new Error("Unexpected PDF branding.")
    }
    branding = next
    return { branding }
  }
}

export function loadPdfBrandingFixture() {
  return extendReadOnlyFixture("/portal/settings?section=branding", customizeSettingsPanels, customizePdfBranding)
}
