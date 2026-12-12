import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadAlertDeliveriesFixture as loadFixture } from "../lib/fixtures/alert-deliveries.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @type {FocusAnchor} */
const deliveriesFocus = {
  id: "alert-deliveries-list",
  selector: 'main > div:has(h1:text-is("Alerts")):has([aria-labelledby="notifications-deliveries-heading"])',
  crop16x9: false, crop9x16: true, highlight: false, padding: 24,
}

/** @type {FocusAnchor} */
const deliveryDialogFocus = {
  id: "alert-delivery-dialog", selector: '[role="dialog"]',
  crop16x9: true, crop9x16: true, highlight: false, padding: 36,
}

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-08",
  slug: "fv-08-alert-deliveries",
  title: "Review alert deliveries",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "alert-deliveries",
  expectedDialogs: ["Delivery", "Conditional Access change: CA - Require MFA for Admins updated"],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["open-deliveries", "filter-delivery-status", "inspect-teams-card", "inspect-webhook-json"],
  },
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/pages/HubPage.tsx",
    "src/renderer/features/notifications/NotificationsPanel.tsx",
    "src/renderer/features/notifications/CardPreview.tsx",
    "src/renderer/features/notifications/api.ts",
    "docs-site/src/content/docs/notifications.md",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated alert history",
    transcriptLine: "Silent walkthrough. The alert delivery history, statuses, and event previews shown use simulated demo data.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review alert deliveries",
    subtitleLines: ["See what was sent, what failed, and what is waiting to retry."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Trace a delivery to its event",
    subtitleLines: ["Use the status, attempt count, and event ID to troubleshoot."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-deliveries", chapter: "Recent deliveries",
      caption: "In Alerts, open Deliveries to see what was sent, what failed, and what is waiting.",
      action: "Show delivery status, destination, attempts, and errors.",
      ready: ready("heading", "Recent deliveries"), focus: deliveriesFocus,
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "filter-delivery-status", chapter: "Filter by status",
      caption: "Choose Failed or Waiting to find deliveries that need attention.",
      action: "Filter to Failed, then Waiting, then return to All.",
      ready: ready("button", "All"),
      focus: {
        id: "alert-deliveries-filters", selector: '[role="group"][aria-label="Show deliveries"]',
        crop16x9: false, crop9x16: true, padding: 48,
      },
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-delivery-email", chapter: "Inspect email preview",
      caption: "Open View and select Email to review the formatted message.",
      action: "Open the failed Teams delivery and inspect its email rendering.",
      ready: ready("button", "Email"), focus: deliveryDialogFocus,
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "inspect-teams-card", chapter: "Inspect Teams card",
      caption: "Select Teams card to review the alert summary, policy, and changed settings.",
      action: "Inspect the Adaptive Card header, facts, and changed policy.",
      ready: ready("button", "Teams card"), focus: deliveryDialogFocus,
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-webhook-json", chapter: "Inspect webhook payload",
      caption: "Select Webhook JSON to find the schema, stable event ID, and changed setting names.",
      action: "Inspect the webhook envelope and scroll to the changed setting names.",
      ready: ready("button", "Webhook JSON"), focus: deliveryDialogFocus,
      holdSeconds: 2.5, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-deliveries",
}

/** @param {CaptureContext} ctx */
export async function runFv08Steps({ page, step, click, observe }) {
  const tile = page.locator('[aria-labelledby="notifications-deliveries-heading"]')
  const filters = tile.getByRole("group", { name: "Show deliveries" })
  const failed = tile.getByRole("listitem").filter({ hasText: "Teams Workflows endpoint returned HTTP 429" })
  const waiting = tile.getByRole("listitem").filter({ hasText: "Temporary timeout; next retry queued." })
  const dialog = page.getByRole("dialog")
  const views = dialog.getByRole("group", { name: "Show as" })

  await step("open-deliveries", undefined, async () => {
    await page.getByRole("link", { name: "Deliveries", exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
    await observe()
    await delay(1900)
    await smoothScrollTo(page, failed.getByText("3 attempts", { exact: true }))
    await delay(2000)
    await smoothScrollTo(page, waiting.getByRole("status"))
    await delay(2200)
  })

  await step("filter-delivery-status", undefined, async () => {
    await observe()
    await click(filters.getByRole("button", { name: "Failed (1)", exact: true }), "Show failed deliveries")
    await filters.getByRole("button", { name: "Failed (1)", exact: true, pressed: true }).waitFor()
    await failed.getByRole("status").waitFor({ state: "visible" })
    await observe()
    await delay(2000)
    await click(filters.getByRole("button", { name: "Waiting (1)", exact: true }), "Show deliveries waiting for a retry")
    await filters.getByRole("button", { name: "Waiting (1)", exact: true, pressed: true }).waitFor()
    await waiting.getByRole("status").waitFor({ state: "visible" })
    await observe()
    await delay(2200)
    await click(filters.getByRole("button", { name: "All", exact: true }), "Return to all delivery statuses")
    await filters.getByRole("button", { name: "All", exact: true, pressed: true }).waitFor()
    await observe()
    await delay(1800)
  })

  await step("inspect-delivery-email", () => click(failed.getByRole("button", { name: "View", exact: true }), "Open delivery details"), async () => {
    const email = page.frameLocator('iframe[title="Email as sent"]')
    await views.getByRole("button", { name: "Teams card", exact: true, pressed: true }).waitFor()
    await observe()
    await delay(1900)
    await click(views.getByRole("button", { name: "Email", exact: true }), "Show the formatted email")
    await views.getByRole("button", { name: "Email", exact: true, pressed: true }).waitFor()
    const emailSummary = email.getByText("Two settings changed on a policy covering administrator sign-ins.", { exact: true })
    await emailSummary.waitFor({ state: "visible" })
    await observe()
    await delay(2200)
    await smoothScrollTo(page, emailSummary)
    await delay(2000)
    await smoothScrollTo(page, email.getByText("1 policy updated", { exact: true }))
    await delay(2200)
    await smoothScrollTo(page, email.getByText("Changed: state, conditions.users.excludeGroups", { exact: true }))
    await delay(2400)
  })

  await step("inspect-teams-card", undefined, async () => {
    await observe()
    await click(views.getByRole("button", { name: "Teams card", exact: true }), "Show the Teams Adaptive Card")
    await views.getByRole("button", { name: "Teams card", exact: true, pressed: true }).waitFor()
    const changedSettings = dialog.getByText("Changed: state, conditions.users.excludeGroups", { exact: true })
    await changedSettings.waitFor({ state: "visible" })
    await observe()
    await delay(2200)
    await smoothScrollTo(page, dialog.getByText("1 policy updated", { exact: true }))
    await delay(1800)
    await smoothScrollTo(page, changedSettings)
    await delay(2000)
  })

  await step("inspect-webhook-json", undefined, async () => {
    await click(views.getByRole("button", { name: "Webhook JSON", exact: true }), "Show the stored webhook envelope")
    await views.getByRole("button", { name: "Webhook JSON", exact: true, pressed: true }).waitFor()
    const json = dialog.locator("pre").filter({ hasText: "tenuvault.notification/v1" })
    await json.waitFor({ state: "visible" })
    await observe()
    await delay(2200)
    await smoothScrollTo(page, json)
    await json.press("End")
    await observe()
    await delay(2300)
  })
}
