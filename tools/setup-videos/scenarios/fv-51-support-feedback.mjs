import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadSupportFeedbackFixture as loadFixture } from "../lib/fixtures/support-feedback.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const version = "#settings-about p:text-is(\"TenuVault Desktop 0.6.5\")"
const help = "aside button:text-is(\"Help\")"
const support = "[role=\"dialog\"]:has(h2:text-is(\"Support\"))"
const menu = "[role=\"menu\"]:has([role=\"menuitem\"]:text-matches(\"^Share feedback\"))"
const form = "[role=\"dialog\"]:has(h2:text-is(\"Share feedback\")) form"
const metadata = "[role=\"dialog\"] ul[aria-label=\"Sent with your feedback\"]"
const attach = "[role=\"dialog\"] div:has(> img[alt=\"Screenshot of this window\"])"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-51",
  slug: "fv-51-support-feedback",
  title: "Find support and review a feedback draft",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "support-feedback",
  expectedDialogs: ["Support", "Share feedback"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/DesktopLayout.tsx",
    "src/renderer/components/SupportDialog.tsx",
    "src/renderer/components/FeedbackDialog.tsx",
    "src/shared/feedback.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated feedback",
    transcriptLine: "The feedback form, app details, and optional attachment use simulated data. Nothing was sent, applied, or written.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Find support and review a feedback draft",
    subtitleLines: ["Find your version, open the support options, and review what feedback includes."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review optional details before sending",
    subtitleLines: ["Read the metadata and attach a screenshot only when you want to share what is in it."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "find-app-version", chapter: "Find the app version",
      caption: "Open Settings → About to see the desktop version. The version helps support identify the build you are using.",
      action: "Show the version in About.",
      ready: ready(version),
      focus: { id: "find-app-version-focus", selector: version, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-help-menu", chapter: "Help menu",
      caption: "The sidebar Help menu gives you separate entries for support, feedback, and release notes.",
      action: "Open Help to show its menu choices.",
      ready: ready(menu),
      focus: { id: "open-help-menu-focus", selector: menu, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-support-options", chapter: "Support options",
      caption: "The Support dialog points to the documentation and a setup call. This paid-plan example also shows Email Support.",
      action: "Open Support and show its options without opening an external link.",
      ready: ready(support),
      focus: { id: "review-support-options-focus", selector: support, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "draft-feedback", chapter: "Draft feedback",
      caption: "Share feedback asks what you were trying to do and what got in the way. A reply-to address is optional.",
      action: "Open Share feedback and fill the two prompts with fictional text.",
      ready: ready(metadata),
      focus: { id: "draft-feedback-focus", selector: form, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-feedback-metadata", chapter: "What feedback includes",
      caption: "Review the app version, operating system, plan, page, and message ID that accompany a submission.",
      action: "Show the exact metadata list in the draft.",
      ready: ready(metadata),
      focus: { id: "review-feedback-metadata-focus", selector: metadata, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-attachment", chapter: "Optional screenshot",
      caption: "The screenshot is off by default. Review the attachment before including it because it can show tenant, policy, or user names.",
      action: "Point to the screenshot option without attaching or sending it.",
      ready: ready(attach),
      focus: { id: "review-attachment-focus", selector: attach, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "find-app-version",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("find-app-version", undefined, () => holdView(page, version))
  await step("open-help-menu", async () => {
    await click(page.locator(help), "Open the Help menu")
  }, () => holdView(page, menu))
  await step("review-support-options", async () => {
    await click(page.getByRole("menuitem", { name: /^Support/ }), "Open support options")
  }, () => holdView(page, support))
  await step("draft-feedback", async () => {
    await page.keyboard.press("Escape")
    await click(page.locator(help), "Open the Help menu again")
    await click(page.getByRole("menuitem", { name: /^Share feedback/ }), "Open the feedback draft")
    await page.getByLabel("What were you trying to do?").fill("Review the backup timeline for this demo.")
    await page.getByLabel("What got in your way, and what would help?").fill("I would like to identify the newest complete backup at a glance.")
  }, () => holdView(page, form))
  await step("review-feedback-metadata", undefined, () => holdView(page, metadata))
  await step("review-attachment", undefined, () => holdView(page, attach))
}
