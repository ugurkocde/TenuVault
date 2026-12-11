import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadTenantReconnectFixture as loadFixture } from "../lib/fixtures/tenant-reconnect.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const row = "#settings-signin div:has(> button:text-is(\"Sign in again\"))"
const reconnect = "#settings-signin button:text-is(\"Sign in again\")"
const change = "#settings-signin button:text-is(\"Change app registration\")"
const registration = "[role=\"dialog\"]:has(h2:text-is(\"Change app registration\"))"
const setup = "[role=\"dialog\"] button:text-matches(\"^Need an app registration\")"
const permissions = "#settings-services"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-53",
  slug: "fv-53-tenant-reconnect",
  title: "Review tenant reconnect and sign-in options",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "tenant-reconnect",
  expectedDialogs: ["Change app registration"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/TenantConnectionSettings.tsx",
    "src/renderer/components/ChooseSignInMethodCard.tsx",
    "src/renderer/components/ServicesSettings.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated reconnect",
    transcriptLine: "The tenant connection, reconnect control, and registration review are simulated. Nothing was sent, applied, or written. Genuine sign-in is reserved for the protected dev/demo lane with user-only sign-in.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review tenant reconnect and sign-in options",
    subtitleLines: ["Locate reconnect, review the registration form, and find the permission check."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Verify access after a real reconnect",
    subtitleLines: ["Complete your administrator-approved sign-in in the protected environment, then check service access."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "read-connection", chapter: "Current connection",
      caption: "In Settings → Sign-in, find the tenant and its current sign-in method. The example already uses its own app registration.",
      action: "Show the connected tenant and the current method.",
      ready: ready(change),
      focus: { id: "read-connection-focus", selector: row, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "locate-reconnect", chapter: "Sign in again",
      caption: "Sign in again reauthenticates the existing registration. Use it when the account needs to reconnect with its current method.",
      action: "Identify the reconnect control without starting sign-in.",
      ready: ready(reconnect),
      focus: { id: "locate-reconnect-focus", selector: reconnect, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-registration-review", chapter: "Review registration change",
      caption: "Change app registration opens the own-app review. Existing backups and schedules stay associated with the tenant.",
      action: "Open the review dialog and leave its client ID field empty.",
      ready: ready(registration),
      focus: { id: "open-registration-review-focus", selector: registration, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-registration-options", chapter: "Existing or new registration",
      caption: "The form accepts an approved client ID and links to setup for a new app registration. Use the option your administrator approves.",
      action: "Show the setup option with the client ID field still blank.",
      ready: ready(setup),
      focus: { id: "review-registration-options-focus", selector: setup, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "return-to-connection", chapter: "Return to the tenant",
      caption: "Close the review to keep the current method. Genuine reconnect or registration changes require interactive sign-in.",
      action: "Cancel the registration review and return to the tenant row.",
      ready: ready(row),
      focus: { id: "return-to-connection-focus", selector: row, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-service-access", chapter: "Recheck access",
      caption: "After signing in, use Services and permissions to review access for enabled services and see what still needs administrator action.",
      action: "Show the Services and permissions section.",
      ready: ready(permissions),
      focus: { id: "find-service-access-focus", selector: permissions, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-connection",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("read-connection", undefined, () => holdView(page, row))
  await step("locate-reconnect", undefined, () => holdView(page, reconnect))
  await step("open-registration-review", async () => {
    await click(page.getByRole("button", { name: "Change app registration", exact: true }), "Open Change app registration")
  }, () => holdView(page, registration))
  await step("review-registration-options", async () => {
    if (await page.getByLabel("Application (client) ID").inputValue() !== "") throw new Error("The demo registration field must stay empty.")
  }, () => holdView(page, setup))
  await step("return-to-connection", async () => {
    await click(page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }), "Close the registration review")
  }, () => holdView(page, row))
  await step("find-service-access", async () => {
    await click(page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Services and permissions", exact: true }), "Open Services and permissions")
  }, () => holdView(page, permissions))
}
