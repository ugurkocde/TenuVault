import { extendSettingsFixture } from "./settings-base.mjs"

/** @param {import("../electron-host.mjs").FixtureHandlers} handlers */
function customize({ ipcHandlers }) {
  // A plain drawing of the window stands in for the screenshot preview. Nothing is captured or sent.
  const preview = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90">'
    + '<rect width="160" height="90" fill="#f5f4f2"/><rect width="34" height="90" fill="#e7e5e1"/>'
    + '<rect x="44" y="10" width="70" height="8" rx="4" fill="#d6d3cd"/>'
    + '<rect x="44" y="26" width="106" height="24" rx="6" fill="#ffffff"/>'
    + '<rect x="44" y="56" width="106" height="24" rx="6" fill="#ffffff"/></svg>',
  )
  const opening = "feedback-opening-1"
  let captured = false
  ipcHandlers["feedback:capture"] = page => {
    if (captured) throw new Error("Feedback was already opened once in this walkthrough.")
    captured = true
    return {
      id: opening, preview, page: typeof page === "string" ? page : undefined,
      context: { appVersion: "0.6.5", os: "win32", osVersion: "11", plan: "pro" },
    }
  }
  ipcHandlers["feedback:discardCapture"] = id => {
    if (id !== opening) throw new Error("Unknown feedback opening.")
  }
  // No send handler: the walkthrough stops before Send feedback, and any send fails the capture.
}

export function loadSupportFeedbackFixture() {
  return extendSettingsFixture("/portal/settings?section=signin", customize)
}
