import { extendSettingsFixture } from "./settings-base.mjs"

/** @param {import("../electron-host.mjs").FixtureHandlers} handlers */
function customize({ ipcHandlers }) {
  // Only the summary the app shows: proxy, user name and where it is kept. No password exists here.
  let saved = [
    { proxy: "proxy.contoso.example:8080", username: "contoso-backup", saved: true },
    { proxy: "proxy2.contoso.example:3128", username: "contoso-backup", saved: false },
  ]
  let forgotten = false
  ipcHandlers["proxy:saved"] = () => saved
  ipcHandlers["proxy:forget"] = () => {
    if (forgotten) throw new Error("The saved proxy sign-ins were already forgotten.")
    forgotten = true
    saved = []
    return saved
  }
}

export function loadProxySignInFixture() {
  return extendSettingsFixture("/portal/settings?section=about", customize)
}
