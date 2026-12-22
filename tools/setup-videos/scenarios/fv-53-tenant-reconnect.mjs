import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadTenantReconnectFixture as loadFixture } from "../lib/fixtures/tenant-reconnect.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {boolean} [landscape] @returns {FocusAnchor} */
function focus(id, selector, landscape = false) {
  return { id, selector, crop16x9: landscape, crop9x16: true, highlight: false, padding: 28 }
}

const dialogTitle = "Change app registration"
// Nav and section together, so the zoom keeps the section list in view.
const layout = 'div:has(> nav[aria-label="Settings sections"])'
const tenantsCard = '#settings-signin .space-y-6 > div:has(h3:has-text("Tenants"))'
const tenantRow = tenantsCard + ' div[id^="sign-in-"]'
const dialog = '[role="dialog"]:has(h2:text-is("Change app registration"))'
const signedIn = '[role="status"] :text("Signed in as admin@contoso.example.")'
const health = '#services .grid:has(h3:text-is("Microsoft Graph sign-in"))'
const checkAgain = '#services button:not([disabled]):text-is("Check again")'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-53",
  slug: "fv-53-tenant-reconnect",
  title: "Reconnect or change a tenant sign-in method",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "tenant-reconnect",
  expectedDialogs: [dialogTitle],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/TenantConnectionSettings.tsx",
    "src/renderer/components/ChooseSignInMethodCard.tsx",
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/ServicesSettings.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Reconnect a tenant",
    subtitleLines: ["Sign in again, review the sign-in method, and check access."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check access after a change",
    subtitleLines: ["After signing in again or changing the app registration, check access in Services and permissions."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-tenant", chapter: "Tenant sign-in",
      caption: "In Settings, Sign-in lists each tenant with the signed-in account, backup storage and sign-in method.",
      action: "Read the tenant row and its sign-in method.",
      ready: ready(tenantRow + ' :text("Sign-in method: Your own app registration")'), focus: focus("tenant-row", layout, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "sign-in-again", chapter: "Sign in again",
      caption: "When Microsoft asks you to sign in again, select Sign in again. TenuVault confirms the account it signed in as.",
      action: "Sign in again and read the confirmation.",
      ready: ready(tenantRow + ' button:not([disabled]):text-is("Sign in again")'),
      focus: focus("signed-in-again", tenantsCard),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-change", chapter: "Change app registration",
      caption: "Change app registration switches the tenant to another registration. Backups and schedules stay with the tenant.",
      action: "Open Change app registration.",
      ready: ready(dialog + " input"), focus: focus("change-dialog", dialog, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "enter-client-id", chapter: "Enter the client ID",
      caption: "Enter the application (client) ID of the other registration. Sign in then opens the Microsoft sign-in. Cancel keeps the current method.",
      action: "Type a client ID, point at Sign in and cancel before any sign-in starts.",
      ready: ready(dialog + " input"), focus: focus("client-id", dialog, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "check-access", chapter: "Check access",
      caption: "Then open Services and permissions and select Check again to confirm what the connection can read.",
      action: "Open Services and permissions and refresh the access check.",
      ready: ready(health), focus: focus("connection-health", health),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-change",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const row = page.locator(tenantRow)
  const sections = page.getByRole("navigation", { name: "Settings sections", exact: true })
  const change = page.getByRole("dialog", { name: dialogTitle, exact: true })
  const clientIdInput = change.getByRole("textbox")

  await step("read-tenant", undefined, async () => {
    await smoothScrollTo(page, row.getByText("Sign-in method: Your own app registration"))
    await delay(4000)
    await smoothScrollTo(page, row.getByText(/^Signed in as admin@contoso\.example/))
    await delay(4500)
  })

  await step("sign-in-again", undefined, async () => {
    await click(row.getByRole("button", { name: "Sign in again", exact: true }), "Sign in again")
    await page.locator(signedIn).waitFor()
    await delay(4500)
  })

  await step("open-change", async () => {
    await page.locator(signedIn).waitFor({ state: "detached", timeout: 10_000 })
    await click(row.getByRole("button", { name: "Change app registration", exact: true }), "Open Change app registration")
  }, async () => {
    await delay(3500)
    await smoothScrollTo(page, change.getByRole("button", { name: /^Need an app registration\?/ }))
    await delay(4500)
  })

  await step("enter-client-id", undefined, async () => {
    await click(clientIdInput, "Enter the client ID")
    await clientIdInput.pressSequentially("00000000-0000-0000-0000-000000000000", { delay: 45 })
    const signIn = change.getByRole("button", { name: "Sign in", exact: true })
    await signIn.waitFor()
    if (!await signIn.isEnabled()) throw new Error("Sign in should be available for a valid client ID.")
    await smoothScrollTo(page, signIn)
    await delay(3000)
    await smoothScrollTo(page, change.getByRole("button", { name: "Cancel", exact: true }))
    await delay(2500)
  })

  await step("check-access", async () => {
    await click(change.getByRole("button", { name: "Cancel", exact: true }), "Cancel before signing in")
    await change.waitFor({ state: "hidden" })
    await click(sections.getByRole("link", { name: "Services and permissions", exact: true }), "Open Services and permissions")
    await page.locator(checkAgain).waitFor()
  }, async () => {
    await delay(2500)
    await click(page.locator(checkAgain), "Check access again")
    await page.locator(checkAgain).waitFor({ timeout: 10_000 })
    await delay(5500)
  })
}
