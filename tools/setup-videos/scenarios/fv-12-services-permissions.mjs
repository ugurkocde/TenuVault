import { setTimeout as delay } from "node:timers/promises"
export { loadServicesPermissionsFixture as loadFixture } from "../lib/fixtures/services-permissions.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {boolean} [landscape] @returns {FocusAnchor} */
function focus(id, selector, landscape = false) {
  return { id, selector, crop16x9: landscape, crop9x16: true, highlight: false, padding: 28 }
}

const signIn = '#services h3:text-is("Microsoft Graph sign-in")'
const health = '#services .grid:has(h3:text-is("Microsoft Graph sign-in"))'
const intune = '#service-intune'
const entra = '#service-entra'
const conditionalAccess = '#service-conditionalAccess'
const permissionRoutes = conditionalAccess + ' [data-permission-routes]'
const toggleTitle = "Turn off Intune?"
const permissionTitle = "Add permissions in the app"
const toggleDialog = '[role="dialog"]:has(h2:text-is("Turn off Intune?"))'
const permissionDialog = '[role="dialog"]:has(h2:text-is("Add permissions in the app"))'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-12",
  slug: "fv-12-services-permissions",
  title: "Check services and permissions",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "services-permissions",
  expectedDialogs: [toggleTitle, permissionTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["inspect-connection", "preview-intune-toggle", "find-missing-permission", "preview-permission-help"],
  },
  sourceAnchors: [
    "src/renderer/components/ServicesSettings.tsx",
    "src/renderer/components/ServicesNavigation.tsx",
    "src/renderer/components/AddPermissions.tsx",
    "src/shared/services/modules.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated access",
    transcriptLine: "Silent walkthrough using simulated connection health, service selections, backup evidence, and missing permissions. The dialog previews make no changes and open no sign-in.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Check services and permissions",
    subtitleLines: ["See what is included in backups and where access needs attention."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Verify backup access",
    subtitleLines: ["After your administrator addresses the gap, check again and verify access with a backup."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "inspect-connection", chapter: "Connection health",
      caption: "In Settings, open Services and permissions. Review sign-in, Backup Reader, and storage readiness.",
      action: "Show the simulated signed-in connection with local backup storage.",
      ready: ready(signIn), focus: focus("connection-health", health),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-intune", chapter: "Intune backup readiness",
      caption: "Intune is on. The simulated last backup verified read access for the types it selected.",
      action: "Find the Intune toggle and separate permission and backup evidence.",
      ready: ready(intune + ' :text-matches("^Verified by the last backup")'),
      focus: focus("intune-readiness", intune), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "preview-intune-toggle", chapter: "Preview turning off Intune",
      caption: "Turning off Intune would exclude it from future backups. Cancel to leave the switch on.",
      action: "Open the Intune confirmation and leave it unapproved.",
      ready: ready(toggleDialog), focus: focus("intune-confirmation", toggleDialog, true),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-entra", chapter: "Entra ID and Conditional Access",
      caption: "The sidebar’s Needs access badge leads to Entra ID. Open Areas and access to find the separate Conditional Access switch.",
      action: "Cancel the confirmation and follow the sidebar to the staged Entra ID status.",
      ready: ready(entra + ' summary:text-matches("^Areas and access")'),
      focus: focus("entra-status", entra), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-missing-permission", chapter: "Identify the permission gap",
      caption: "Conditional Access is on, but this simulated check reports a missing backup permission. Expand the details to review the available ways to address it.",
      action: "Expand Areas and access and inspect the Conditional Access permission notice.",
      ready: ready(permissionRoutes + ' :text-is("Policy.Read.All")'),
      focus: focus("missing-backup-permission", permissionRoutes),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "preview-permission-help", chapter: "Preview permission help",
      caption: "Add in the app shows the permission to review and the sign-in prerequisite. This preview stops before sign-in.",
      action: "Open the permission help dialog before the sign-in step.",
      ready: ready(permissionDialog), focus: focus("permission-help-dialog", permissionDialog, true),
      masks: [{
        id: "permission-dialog-identifiers", selector: permissionDialog + ' p:has-text("Client ID:")',
        required: true, padding: 3, reason: "Cover the synthetic client and tenant identifiers shown in the permission dialog.",
      }],
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "recheck-connection", chapter: "Check again",
      caption: "After an administrator addresses a permission gap, use Check again. A backup verifies what the connection can read.",
      action: "Close the dialog and refresh the same simulated health report without granting access.",
      ready: ready('#services button:not([disabled]):text-is("Check again")'),
      focus: focus("check-again", '#services div:has(> button:text-is("Check again"))'),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "inspect-intune",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const scrollTo = (/** @type {import("playwright").Locator} */ locator) => locator.evaluate(
    element => element.scrollIntoView({ block: "center" }),
  )
  const intuneCard = page.locator(intune)
  const intuneSwitch = intuneCard.getByRole("switch", { name: "Include Intune in backups", checked: true })
  const entraCard = page.locator(entra)
  const entraAreas = entraCard.locator(":scope > details > summary").filter({ hasText: "Areas and access" })
  const caCard = page.locator(conditionalAccess)
  const permissionHelp = page.getByRole("dialog", { name: permissionTitle, exact: true })
  const confirmation = page.getByRole("dialog", { name: toggleTitle, exact: true })
  const checkAgain = page.getByRole("button", { name: "Check again", exact: true })

  await step("inspect-connection", () => scrollTo(page.locator(health)), async () => {
    await delay(7000)
  })

  await step("inspect-intune", () => scrollTo(intuneCard), async () => {
    await intuneSwitch.waitFor()
    await delay(7000)
  })

  await step("preview-intune-toggle", () => click(intuneCard.locator('label:has([role="switch"][aria-label="Include Intune in backups"])'), "Preview the Intune off confirmation"), async () => {
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).waitFor()
    await delay(7000)
  })

  await step("inspect-entra", async () => {
    await click(confirmation.getByRole("button", { name: "Cancel", exact: true }), "Cancel the Intune change")
    await intuneSwitch.waitFor()
    const sidebar = page.getByRole("region", { name: "Services", exact: true })
    await click(sidebar.getByRole("link", { name: "Entra ID Needs access", exact: true }), "Open the Entra ID service status")
    await scrollTo(entraCard)
  }, async () => {
    await entraCard.getByRole("switch", { name: "Include Entra ID in backups", checked: false }).waitFor()
    await delay(7500)
  })

  await step("find-missing-permission", async () => {
    await click(entraAreas, "Expand Areas and access")
    await caCard.getByRole("switch", { name: "Include Conditional Access in backups", checked: true }).waitFor()
    await click(caCard.getByRole("button", { name: "Details: Needs 1 more permission.", exact: true }), "Show the missing permission and help options")
    await scrollTo(page.locator(permissionRoutes))
  }, async () => {
    await delay(8000)
  })

  await step("preview-permission-help", () => click(caCard.getByRole("button", { name: "Add in the app", exact: true }), "Open the read-only permission walkthrough"), async () => {
    await permissionHelp.getByRole("button", { name: "Sign in to preview", exact: true }).waitFor()
    await delay(7500)
  })

  await step("recheck-connection", async () => {
    await click(permissionHelp.getByRole("button", { name: "Close", exact: true }).last(), "Close without signing in")
    await click(checkAgain, "Refresh the simulated access check")
    await scrollTo(checkAgain)
  }, async () => {
    await delay(7000)
  })
}
