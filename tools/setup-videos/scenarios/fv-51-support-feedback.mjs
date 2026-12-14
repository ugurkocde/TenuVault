import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadSupportFeedbackFixture as loadFixture } from "../lib/fixtures/support-feedback.mjs"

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

const supportTitle = "Support"
const feedbackTitle = "Share feedback"
const about = "#settings-about"
// Nav and section together, so the zoom keeps the section list in view.
const layout = 'div:has(> nav[aria-label="Settings sections"])'
const helpMenu = '[role="menu"]:has([role="menuitem"]:has-text("Share feedback"))'
const supportDialog = '[role="dialog"]:has(h2:text-is("Support"))'
const feedbackDialog = '[role="dialog"]:has(h2:text-is("Share feedback"))'
const sentWith = feedbackDialog + ' ul[aria-label="Sent with your feedback"]'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-51",
  slug: "fv-51-support-feedback",
  title: "Find support and send feedback",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "support-feedback",
  expectedDialogs: [supportTitle, feedbackTitle],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/DesktopLayout.tsx",
    "src/renderer/components/SupportDialog.tsx",
    "src/renderer/components/FeedbackDialog.tsx",
    "src/renderer/pages/SettingsPage.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Find support and send feedback",
    subtitleLines: ["Check your version, reach support, and see what feedback includes."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Nothing is sent until you choose Send",
    subtitleLines: ["Review what goes with your feedback, then send it, or use Support for blocking problems."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-version", chapter: "Version in About",
      caption: "In Settings, open About to see the installed TenuVault version and links to the license and website.",
      action: "Open the About section and read the version.",
      ready: ready('nav[aria-label="Settings sections"] a[aria-current="page"]:has-text("Sign-in")'), focus: focus("about-card", layout, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-help", chapter: "Help menu",
      caption: "Help at the bottom of the sidebar opens What’s new, Share feedback and Support.",
      action: "Open the Help menu in the sidebar.",
      ready: ready(helpMenu), focus: focus("help-menu", helpMenu, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-support", chapter: "Support",
      caption: "Support links to the documentation, email support on Pro and MSP, and a free setup call.",
      action: "Open Support and read the contact options without opening a link.",
      ready: ready(supportDialog + ' button:has-text("Email Support")'), focus: focus("support-dialog", supportDialog, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-feedback", chapter: "Share feedback",
      caption: "Share feedback asks two questions. The screenshot is optional and starts unticked every time.",
      action: "Close Support and open Share feedback from the Help menu.",
      ready: ready(feedbackDialog + ' button[role="checkbox"][aria-checked="false"]'), focus: focus("feedback-dialog", feedbackDialog, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "write-feedback", chapter: "Write your answers",
      caption: "Describe what you tried and what got in your way. Sent with your feedback lists everything that goes along.",
      action: "Type both answers and read the details list.",
      ready: ready(sentWith + ' li:has-text("App version: 0.6.5")'), focus: focus("feedback-details", feedbackDialog, true),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "keep-draft", chapter: "Close without sending",
      caption: "Nothing is sent until you select Send feedback. Cancel keeps your answers while TenuVault runs.",
      action: "Cancel the dialog without sending.",
      ready: { ...ready(about + ':not([hidden]) p:text-is("TenuVault Desktop 0.6.5")'), forbidSelectors: [feedbackDialog] },
      focus: focus("about-after", about),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "write-feedback",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const sections = page.getByRole("navigation", { name: "Settings sections", exact: true })
  const help = page.locator("aside").getByRole("button", { name: "Help", exact: true })
  const support = page.getByRole("dialog", { name: supportTitle, exact: true })
  const feedback = page.getByRole("dialog", { name: feedbackTitle, exact: true })
  const send = feedback.getByRole("button", { name: "Send feedback", exact: true })

  await step("read-version", undefined, async () => {
    await delay(1500)
    await click(sections.getByRole("link", { name: "About", exact: true }), "Open the About section")
    await page.locator(about + ':not([hidden]) p:text-is("TenuVault Desktop 0.6.5")').waitFor()
    await smoothScrollTo(page, page.locator(about + " p").first())
    await delay(8000)
  })

  await step("open-help", () => click(help, "Open the Help menu"), async () => {
    await delay(6500)
  })

  await step("open-support", () => click(page.getByRole("menuitem").filter({ hasText: "Support" }), "Open Support"), async () => {
    await smoothScrollTo(page, support.getByRole("button", { name: "Documentation", exact: true }))
    await delay(4000)
    await smoothScrollTo(page, support.getByRole("button").filter({ hasText: "setup call" }))
    await delay(4500)
  })

  await step("open-feedback", async () => {
    await click(support.getByRole("button", { name: "Close", exact: true }), "Close Support")
    await support.waitFor({ state: "hidden" })
    await click(help, "Open the Help menu again")
    await click(page.getByRole("menuitem", { name: "Share feedback", exact: true }), "Open Share feedback")
  }, async () => {
    await delay(4000)
    await smoothScrollTo(page, feedback.getByRole("img", { name: "Screenshot of this window", exact: true }))
    await delay(4500)
  })

  await step("write-feedback", undefined, async () => {
    const goal = feedback.getByLabel("What were you trying to do?", { exact: true })
    const blocker = feedback.getByLabel("What got in your way, and what would help?", { exact: true })
    // Move the pointer off an empty required field, so Chromium shows no "fill out this field" tooltip.
    const clearPointer = async () => {
      const box = await feedback.getByRole("heading", { name: feedbackTitle, exact: true }).boundingBox()
      if (box) await page.mouse.move(box.x + box.width + 120, box.y + box.height / 2, { steps: 8 })
    }
    await click(goal, "Answer the first question")
    await clearPointer()
    await goal.pressSequentially("Set up a nightly backup for a second tenant.", { delay: 35 })
    await click(blocker, "Answer the second question")
    await clearPointer()
    await blocker.pressSequentially("I could not find where to set the time zone. A hint next to the time would help.", { delay: 30 })
    if (!await send.isEnabled()) throw new Error("Send feedback should be available once both answers are written.")
    await smoothScrollTo(page, page.locator(sentWith))
    await delay(6000)
    await smoothScrollTo(page, send)
    await delay(3500)
  })

  await step("keep-draft", async () => {
    await click(feedback.getByRole("button", { name: "Cancel", exact: true }), "Close without sending")
    await feedback.waitFor({ state: "hidden" })
  }, async () => {
    await delay(7000)
  })
}
