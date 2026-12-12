import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadProxySignInFixture as loadFixture } from "../lib/fixtures/proxy-sign-in.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const nav = "nav[aria-label=\"Settings sections\"] a[aria-current=\"page\"][href$=\"?section=signin\"]"
const proxy = "#settings-signin div:has(> :text-is(\"Proxy sign-in\"))"
const saved = "#settings-signin li:has-text(\"proxy.contoso.example\")"
const forget = "#settings-signin button:text-is(\"Forget proxy sign-in\")"
const description = "#settings-signin :text-is(\"Credentials TenuVault uses for a proxy that requires authentication.\")"
const tenant = "#settings-signin p:text-is(\"Contoso Demo\")"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-50",
  slug: "fv-50-proxy-sign-in",
  title: "Review and forget proxy sign-in",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "proxy-sign-in",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/preload/index.ts",
    "src/shared/ipc.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated proxy sign-in",
    transcriptLine: "The proxy sign-in entry and Forget control are shown with simulated data. No credential values are shown. Nothing was sent, removed, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review and forget proxy sign-in",
    subtitleLines: ["Find saved proxy sign-ins and identify the control that clears them."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Confirm you can sign in to the proxy again",
    subtitleLines: ["After forgetting proxy sign-in, expect a prompt the next time the proxy requires authentication."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "find-sign-in", chapter: "Sign-in settings",
      caption: "Open Settings → Sign-in. The tenant section shows the account used for the tenant and where its backups are stored.",
      action: "Show the active Sign-in section.",
      ready: ready(saved),
      focus: { id: "find-sign-in-focus", selector: nav, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "locate-proxy-card", chapter: "Proxy sign-in",
      caption: "The Proxy sign-in card appears when TenuVault has a sign-in for an authenticating proxy. It sits below the tenant settings.",
      action: "Locate the proxy card heading.",
      ready: ready(proxy),
      focus: { id: "locate-proxy-card-focus", selector: proxy, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-saved-entry", chapter: "Saved entry",
      caption: "Review the proxy host, account label, and whether the sign-in is saved on this computer or lasts until the app quits.",
      action: "Show the fictional saved entry and storage state.",
      ready: ready(saved),
      focus: { id: "read-saved-entry-focus", selector: saved, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-forget-control", chapter: "Forget proxy sign-in",
      caption: "Forget proxy sign-in clears the proxy sign-ins TenuVault has saved. The control applies to the card’s entries as a group.",
      action: "Locate the bulk Forget proxy sign-in control without activating it.",
      ready: ready(forget),
      focus: { id: "review-forget-control-focus", selector: forget, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-proxy-scope", chapter: "What the proxy uses",
      caption: "A proxy sign-in authenticates the app to a proxy that asks for it. TenuVault prompts again the next time that proxy requires authentication.",
      action: "Show the proxy card’s description.",
      ready: ready(description),
      focus: { id: "review-proxy-scope-focus", selector: description, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "return-to-tenant", chapter: "Tenant sign-in remains separate",
      caption: "Use the tenant row to review the tenant’s sign-in and backup storage. Proxy authentication has its own controls below.",
      action: "Return to the fictional tenant row.",
      ready: ready(tenant),
      focus: { id: "return-to-tenant-focus", selector: tenant, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-saved-entry",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step }) {
  await step("find-sign-in", undefined, () => holdView(page, nav))
  await step("locate-proxy-card", undefined, () => holdView(page, proxy))
  await step("read-saved-entry", undefined, () => holdView(page, saved))
  await step("review-forget-control", undefined, () => holdView(page, forget))
  await step("review-proxy-scope", undefined, () => holdView(page, description))
  await step("return-to-tenant", undefined, () => holdView(page, tenant))
}
