import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers }) {
  // This fictional vector mark is supplied directly to the HTML preview. The actual
  // upload control accepts raster files, and the fixture never saves or exports a PDF.
  const mark = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 126 24"><path fill="#E4674B" d="M12 1 23 12 12 23 1 12z"/><path fill="#161514" d="m8 12 4-4 4 4-4 4z"/><text x="29" y="16" fill="#161514" font-family="sans-serif" font-size="12" font-weight="bold">Contoso Demo</text></svg>'
  ipcHandlers["pdfBranding:get"] = () => ({
    branding: {
      companyName: "Contoso Demo",
      logo: { dataUrl: "data:image/svg+xml," + encodeURIComponent(mark) },
      colors: { primary: "#161514", accent: "#E4674B" },
      preparedBy: "Demo Operations",
      classification: "Internal",
      footerText: "Contoso Demo · Configuration evidence",
    },
  })
}

export function loadPdfBrandingFixture() {
  return loadBatch4Fixture("/portal/settings?section=branding", customize, { settings: true })
}
