import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/change-reports.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-18",
  slug: "fv-18-change-reports",
  title: "Change reports and email delivery",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "change-reports",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/reports/ChangeReportsTab.tsx",
    "src/renderer/features/reports/ReportView.tsx",
    "src/shared/reports/change-report.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated change reports and email send",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for change reports and email send.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Change reports and email delivery",
    subtitleLines: ["Compare two backups, review attribution, and check email delivery."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Choose a report format and review scheduled delivery."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }, {
    id: "recipient-addresses", selector: "#report-recipients",
    required: false, padding: 2, reason: "Cover the recipient field and its sample address placeholder.",
  }],
  steps: [
    {
      id: "choose-period", chapter: "Select the backup period",
      caption: "The default period compares the latest complete backup with the one before it.",
      action: "Select the backup period.",
      ready: { selector: "button:text-is(\"Generate report\"):enabled", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-period", selector: "[aria-labelledby=\"new-report-heading\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "generate-report", chapter: "Generate a report",
      caption: "Generate a simulated report and read which policy changed.",
      action: "Generate a report.",
      ready: { selector: "[aria-label=\"Report actions\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "generate-report", selector: "[aria-labelledby=\"reports-list-heading\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-settings", chapter: "Review values and attribution",
      caption: "The firewall changed from Off to On. The matching audit event names Demo Operator.",
      action: "Review values and attribution.",
      ready: { selector: "section[aria-label=\"Changed items\"]:has-text(\"Demo Operator\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-settings", selector: "section[aria-label=\"Changed items\"]:has-text(\"Demo Operator\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-export", chapter: "Review export formats",
      caption: "Use PDF for a readable report, Markdown for notes, or JSON for structured data.",
      action: "Review export formats.",
      ready: { selector: "[role=\"menu\"]:has-text(\"Markdown\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-export", selector: "[role=\"menu\"]:has-text(\"Markdown\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "export-markdown", chapter: "Preview a Markdown export",
      caption: "The simulated export returns a Markdown file name. Use this format to include the diff in an operations note.",
      action: "Select Markdown and inspect the simulated export notice.",
      ready: { selector: '[role="status"]:has(strong:text-is("Demo change report.md"))', timeoutMs: 12_000, dismissHover: true },
      focus: { id: "export-markdown", selector: '[role="status"]:has(strong:text-is("Demo change report.md"))', highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "simulate-send", chapter: "Simulate email delivery",
      caption: "Send by email uses the configured demo recipients. This email send is simulated.",
      action: "Simulate email delivery.",
      ready: { selector: "button[aria-expanded=true]:has-text(\"Sent to 1 recipient\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "simulate-send", selector: "button[aria-expanded=true]:has-text(\"Sent to 1 recipient\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-automation", chapter: "Review scheduled delivery",
      caption: "Review recipients, the attachment format, and whether to send after a scheduled backup.",
      action: "Review scheduled delivery.",
      ready: { selector: "#report-email-settings", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "inspect-automation", selector: "#report-email-settings", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-period",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("choose-period", undefined, async () => {
    await page.locator("button:text-is(\"Generate report\"):enabled").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("generate-report", async () => {
    await click(button("Generate report"), "Generate a report")
  }, async () => {
    await page.locator("[aria-label=\"Report actions\"]").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("read-settings", undefined, async () => {
    await page.locator("section[aria-label=\"Changed items\"]:has-text(\"Demo Operator\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("review-export", async () => {
    await click(button("Export Workstation configuration changes"), "Review export formats")
  }, async () => {
    await page.locator("[role=\"menu\"]:has-text(\"Markdown\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("export-markdown", async () => {
    await click(page.getByRole("menuitem", { name: "Markdown", exact: true }), "Simulate exporting the Markdown report")
  }, async () => {
    await delay(6_000)
  })

  await step("simulate-send", async () => {
    await click(button("Send by email"), "Simulate the email send")
  }, async () => {
    await page.locator("button[aria-expanded=true]:has-text(\"Sent to 1 recipient\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("inspect-automation", undefined, async () => {
    await page.locator("#report-email-settings").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })
}
