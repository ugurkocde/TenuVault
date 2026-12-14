import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { loadGovernanceFixture } from "../lib/fixtures/governance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

export const loadFixture = () => loadGovernanceFixture("/portal/operations/health-review")

const statusTiles = 'main div.grid:has(> * :text-is("Last review"))'
const schedule = '[aria-labelledby="health-schedule-heading"]'
const findingsTile = '[aria-labelledby="health-findings-heading"]'
const endpointsTile = '[aria-labelledby="health-endpoints-heading"]'
const webhookRow = `${endpointsTile} li:has-text("Service desk webhook")`
const portfolio = '[aria-labelledby="health-portfolio-heading"]'
const payloadTitle = "Payload preview"

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true, forbidSelectors: ["main .animate-pulse"] }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 24) {
  return { id, selector, crop16x9: false, crop9x16: false, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-35",
  slug: "fv-35-health-review",
  title: "Run health reviews and send opt-in notifications",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance",
  expectedDialogs: [payloadTitle],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/features/health-review/HealthReviewTab.tsx",
    "src/renderer/features/health-review/FindingsList.tsx",
    "src/renderer/features/health-review/EndpointsPanel.tsx",
    "src/renderer/features/health-review/PortfolioHealth.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review tenant health on a schedule",
    subtitleLines: ["Find stale backups and open work, then notify only the endpoints you choose."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check what is sent first",
    subtitleLines: ["Preview the payload: counts, severities and keys only. No tokens or policy content."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-review-status", chapter: "Review status",
      caption: "In Operations, Health review shows the last review, how old its evidence is, and the open findings.",
      action: "Read the status tiles, the stale evidence notice and the review schedule.",
      ready: ready(`${statusTiles}:has-text("1 critical, 1 high, 2 medium, 1 low")`), focus: focus("health-status", statusTiles),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "work-findings", chapter: "Work through findings",
      caption: "Each finding names its evidence date and links to the screen that fixes it. Give it an owner.",
      action: "Read the findings and assign an owner to the expired deviations.",
      ready: ready(`${findingsTile}:has-text("Entra ID backup is 52 hours old")`), focus: focus("health-findings", findingsTile, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "preview-payload", chapter: "Preview the payload",
      caption: "Notifications stay off until you add an endpoint. Preview payload shows exactly what a webhook receives.",
      action: "Open the webhook payload preview and scroll through the counts and finding keys.",
      ready: { role: { role: "heading", name: payloadTitle }, timeoutMs: 12_000, dismissHover: true },
      focus: focus("health-payload-preview", '[role="dialog"]', 36), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "send-test", chapter: "Send a test",
      caption: "Send test posts a test message and records the result as the endpoint’s last delivery.",
      action: "Send a test to the webhook and read the delivery result.",
      ready: ready(`${webhookRow}:has(button:text-is("Send test"))`), focus: focus("health-webhook", endpointsTile, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "customer-triage", chapter: "Customer triage (MSP)",
      caption: "On MSP, Load customers lists each customer’s last review, open findings and owners.",
      action: "Load the customer triage table and compare the two customers.",
      ready: ready(`${portfolio}:has(button:text-is("Load customers"))`), focus: focus("health-customer-triage", portfolio, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "work-findings",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const scheduleTile = page.locator(schedule)
  const list = page.locator(findingsTile)
  const endpoints = page.locator(endpointsTile)
  const webhook = page.locator(webhookRow)
  const dialog = page.getByRole("dialog", { name: payloadTitle })
  const triage = page.locator(portfolio)

  await step("read-review-status", undefined, async () => {
    await page.getByRole("heading", { name: "Operations", exact: true }).first().waitFor()
    await observe()
    await delay(3000)
    await smoothScrollTo(page, page.getByRole("status", { name: "Stale evidence" }))
    await observe()
    await delay(3000)
    await smoothScrollTo(page, scheduleTile.getByText(/^Thresholds:/))
    await observe()
    await delay(2800)
  })

  await step("work-findings", () => smoothScrollTo(page, list), async () => {
    await observe()
    await delay(2800)
    const expired = list.locator("li").filter({ hasText: "2 accepted deviations have expired" })
    await smoothScrollTo(page, expired)
    const owner = expired.getByPlaceholder("Owner")
    await click(owner, "Enter an owner")
    await owner.pressSequentially("Security lead", { delay: 60 })
    await click(expired.getByRole("button", { name: "Save owner", exact: true }), "Save the owner")
    await page.getByText("Owner saved", { exact: true }).first().waitFor()
    await observe()
    await delay(2600)
    await click(list.getByRole("button", { name: "Show 1 resolved", exact: true }), "Show the resolved finding")
    await list.getByText(/resolved by fresh evidence/).waitFor()
    await smoothScrollTo(page, list.getByText(/resolved by fresh evidence/))
    await observe()
    await delay(2800)
  })

  await step("preview-payload", async () => {
    await smoothScrollTo(page, endpoints)
    await click(webhook.getByRole("button", { name: "Preview payload", exact: true }), "Preview the webhook payload")
  }, async () => {
    const json = dialog.locator("pre")
    await json.getByText(/tenuvault\.health-review\/v1/).waitFor()
    await observe()
    await delay(3200)
    await json.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: "smooth" }))
    await observe()
    await delay(3000)
  })
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })

  await step("send-test", () => smoothScrollTo(page, webhook), async () => {
    await observe()
    await delay(2400)
    await click(webhook.getByRole("button", { name: "Send test", exact: true }), "Send a test to the webhook")
    await webhook.getByText(/Last delivery succeeded \(.*, test\)/).waitFor()
    await observe()
    await delay(3200)
  })

  await step("customer-triage", () => smoothScrollTo(page, triage), async () => {
    await click(triage.getByRole("button", { name: "Load customers", exact: true }), "Load the customer triage")
    await triage.getByRole("rowheader", { name: "Northwind Traders" }).waitFor()
    await smoothScrollTo(page, triage.locator("table"))
    await observe()
    await delay(3400)
    await smoothScrollTo(page, triage.getByText("2 critical", { exact: true }))
    await observe()
    await delay(3000)
  })
}
