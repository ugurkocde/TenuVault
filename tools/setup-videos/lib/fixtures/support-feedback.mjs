import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers }) {
  const id = "demo-feedback-opening"
  // The attachment is an illustration of the sample screen. No host window is captured.
  const preview = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><rect width="160" height="90" fill="#161514"/><path d="M42 8h110v74H42z" fill="#fff"/><path d="M50 20h60v4H50zm0 12h92v3H50zm0 9h80v3H50z" fill="#161514"/><text x="50" y="69" fill="#E4674B" font-size="9">Demo screenshot</text></svg>'
  ipcHandlers["feedback:capture"] = page => {
    if (page !== "Settings") throw new Error("Unexpected demo feedback page.")
    return {
      id, preview: "data:image/svg+xml," + encodeURIComponent(preview), page,
      context: { appVersion: "0.6.5", os: "linux", plan: "pro" },
    }
  }
  ipcHandlers["feedback:discardCapture"] = openingId => {
    if (openingId !== id) throw new Error("Unknown demo feedback opening.")
  }
}

export function loadSupportFeedbackFixture() {
  return loadBatch4Fixture("/portal/settings?section=about", customize, { settings: true })
}
