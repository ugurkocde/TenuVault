import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { i18n, languagePreference } from "./lib/i18n"
import { App } from "./App"
import { bridge } from "./lib/bridge"
import { installFetchBridge } from "./lib/fetch-bridge"
import { replaceAlerts } from "./lib/toast"
import "./desktop.css"

window.addEventListener("unhandledrejection", (event) => {
  console.error("Unhandled promise rejection:", event.reason)
})

const chrome = bridge.windowChrome
const root = document.documentElement
root.lang = i18n.language
i18n.on("languageChanged", language => { root.lang = language })
root.dataset.chrome = chrome?.kind ?? "native"
if (chrome?.kind === "mac") {
  chrome.onFullscreenChanged(fullscreen => root.toggleAttribute("data-fullscreen", fullscreen))
}

installFetchBridge(bridge)
// Installs that chose a language before the main process followed it.
void bridge.preferences.get().then(({ language = "system" }) => {
  if (language !== languagePreference()) return bridge.preferences.set({ language: languagePreference() })
}).catch(() => undefined)
replaceAlerts()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
