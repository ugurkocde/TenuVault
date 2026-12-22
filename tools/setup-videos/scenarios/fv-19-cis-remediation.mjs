import { setTimeout as delay } from "node:timers/promises"
import { acceptChangeDisclaimer, captureLiveDesktopScenario, onboardLabTenant, waitBetweenSteps } from "../lib/live-electron-host.mjs"
import { labGraph } from "../lib/live-lab.mjs"

/** @import { LiveCaptureOptions } from "./registry.mjs" */
/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { LabCredentials } from "../lib/live-lab.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

/**
 * A disposable, unassigned Settings Catalog policy with one setting that misses CIS Level 1 (real-time monitoring off).
 * The recording remediates only this finding, so only this policy changes. Cleanup deletes it.
 */
const POLICY = "WIN - Defender troubleshooting"
const POLICIES = "/deviceManagement/configurationPolicies"
const SETTING = "device_vendor_msft_policy_config_defender_allowrealtimemonitoring"
const FINDING = "2.7 Ensure 'Allow Realtime Monitoring' is set to 'Allowed'"
/** @param {string} role @param {string} name @param {number} [timeoutMs] @returns {ReadyAnchor} */
const ready = (role, name, timeoutMs = 30_000) => ({ role: { role, name }, timeoutMs, dismissHover: true })
const main = { selector: "main", crop16x9: false, padding: 24 }

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-19",
  slug: "fv-19-cis-remediation",
  title: "Assess and remediate a CIS Benchmark",
  mode: "live",
  liveAdapter: "tenuvault-lab",
  theme: "app-charcoal-coral",
  expectedDialogs: ["Apply this change set"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "docs-site/src/content/docs/baselines/cis-benchmarks.md",
    "src/shared/disclaimer.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "CIS Benchmarks: assess and remediate",
    subtitleLines: ["Compare the tenant with a benchmark, then fix one finding through a reviewed change."], durationSeconds: 5,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Run the assessment again",
    subtitleLines: ["Check that the finding closed. A rollback stays available as its own reviewed change."], durationSeconds: 5,
  },
  steps: [
    {
      id: "load-benchmark", chapter: "Load a benchmark",
      caption: "Load a CIS Benchmark and Level from the delivery service, then start the assessment.",
      action: "Load Microsoft Defender Antivirus Level 1 and start the assessment.",
      ready: { text: "Load a benchmark pack from the TenuVault delivery service. The pack is saved in encrypted storage on this device for the selected tenant.", timeoutMs: 60_000, dismissHover: true },
      focus: { id: "cis-load", ...main },
      holdSeconds: 2, resultProvenance: "live",
    },
    {
      id: "review-results", chapter: "Read the results",
      caption: "Read the pass rate, then filter to the findings whose setting differs from the benchmark.",
      action: "Review the readiness summary and filter to Different findings.",
      ready: { text: "Recommendation pass rate", timeoutMs: 180_000 },
      focus: { id: "cis-results", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
    {
      id: "plan-remediation", chapter: "Plan the remediation",
      caption: "Select the finding and plan its remediation. It updates the one policy that holds it.",
      action: "Select the real-time monitoring finding and plan its remediation.",
      ready: { text: FINDING, timeoutMs: 30_000 },
      focus: { id: "cis-plan", ...main },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "approve", chapter: "Review and approve",
      caption: "Review the change against the live tenant, then approve it with a note.",
      action: "Review against the live tenant and approve.",
      ready: ready("button", "Review against the live tenant"),
      focus: { id: "cis-approve", ...main },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "apply", chapter: "Apply the change",
      caption: "Apply backs up first and captures the current state, so a rollback can be planned.",
      action: "Apply the approved change set.",
      ready: ready("button", "Back up and apply"),
      focus: { id: "cis-apply", selector: '[role="dialog"]', crop16x9: true, padding: 40 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
    {
      id: "verified", chapter: "Verified",
      caption: "The operation is verified in the tenant. Preview rollback plans the way back.",
      action: "Show the verified operation and the rollback preview.",
      ready: ready("button", "Preview rollback", 300_000),
      focus: { id: "cis-verified", ...main },
      holdSeconds: 3, resultProvenance: "live",
    },
  ],
  posterStep: "review-results",
}

/** @param {ReturnType<typeof labGraph>} graph @param {(line: string) => void} [log] */
async function removeLeftovers(graph, log = () => {}) {
  const page = await graph.request("GET", `${POLICIES}?$filter=${encodeURIComponent(`name eq '${POLICY}'`)}&$select=id,name`)
  for (const item of page?.value ?? []) {
    await graph.request("DELETE", `${POLICIES}/${item.id}`, undefined, { allow404: true })
    log("Deleted " + item.name)
  }
}

/** @param {{ lab: LabCredentials }} context */
async function setup({ lab }) {
  const graph = labGraph(lab)
  await removeLeftovers(graph)
  const policy = await graph.request("POST", POLICIES, {
    name: POLICY, description: "Temporary Defender settings for troubleshooting.", platforms: "windows10", technologies: "mdm,microsoftSense",
    settings: [{
      "@odata.type": "#microsoft.graph.deviceManagementConfigurationSetting",
      settingInstance: {
        "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance", settingDefinitionId: SETTING,
        choiceSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingValue", value: SETTING + "_0", children: [] },
      },
    }],
  })
  return { policyId: policy.id }
}

/** @param {{ lab: LabCredentials, log: (line: string) => void }} context */
async function cleanup({ lab, log }) {
  await removeLeftovers(labGraph(lab), log)
}

/** @param {import("playwright").Page} page */
const history = page => page.getByRole("heading", { name: "Remediation history" })

/** @param {CaptureContext & { host: import("../lib/live-electron-host.mjs").LiveHost, setup: unknown }} context */
export async function runSteps({ page, step, click, observe, host, setup: created }) {
  const { policyId } = /** @type {{ policyId: string }} */ (created)
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  await step("load-benchmark", undefined, async () => {
    await observe()
    await delay(2500)
    // The cards list Windows 11, Microsoft Defender Antivirus and macOS, in that order.
    await click(button("Level 1").nth(1), "Load Microsoft Defender Antivirus Level 1")
    await page.getByText("Loaded: Microsoft Defender Antivirus 1.0.0 Level 1", { exact: false }).waitFor({ timeout: 60_000 })
    await observe()
    await delay(2000)
    await click(button("Start assessment"), "Start the assessment")
  })
  await waitBetweenSteps(page, () => page.getByRole("button", { name: /^Different \d+/ }).isVisible(), 180_000, "the assessment")

  await step("review-results", async () => {
    for (const clear of await page.getByRole("button", { name: "Clear", exact: true }).all()) await clear.click().catch(() => {})
    await page.getByText("Recommendation pass rate").first().scrollIntoViewIfNeeded()
  }, async () => {
    await observe()
    await delay(3500)
    await click(page.getByRole("button", { name: /^Different \d+/ }), "Show Different findings")
    await page.getByText(FINDING).first().scrollIntoViewIfNeeded()
    await observe()
    await delay(3000)
  })

  await step("plan-remediation", undefined, async () => {
    await click(page.getByRole("checkbox", { name: /Allow Realtime Monitoring/ }).first(), "Select the finding")
    await observe()
    await delay(1500)
    await click(page.getByRole("button", { name: /^Plan remediation for 1 selected/ }), "Plan the remediation")
    await history(page).scrollIntoViewIfNeeded()
    await page.getByRole("button", { name: new RegExp("update\\s*" + POLICY) }).waitFor()
    await observe()
    await delay(3000)
  })

  await step("approve", undefined, async () => {
    await click(button("Review against the live tenant"), "Review against the live tenant")
    const note = page.getByPlaceholder("Why this change is approved or rejected")
    await note.waitFor()
    await observe()
    await delay(2000)
    await click(note, "Add a decision note")
    await note.pressSequentially("CIS L1: turn real-time monitoring back on.", { delay: 35 })
    await click(button("Approve this content and target state"), "Approve the change")
    await page.getByText(/^Approved by /).first().waitFor()
    await observe()
    await delay(2000)
  })

  await step("apply", () => click(button("Apply to tenant"), "Apply to the tenant"), async () => {
    const dialog = page.getByRole("dialog", { name: "Apply this change set" })
    await observe()
    await delay(3500)
    await click(dialog.getByRole("checkbox"), "Confirm the irreversible steps")
    await delay(800)
    await click(dialog.getByRole("button", { name: "Back up and apply" }), "Back up and apply")
  })
  await waitBetweenSteps(page, () => button("Preview rollback").isVisible(), 300_000, "the apply")

  await step("verified", async () => {
    await page.getByText(/verified/).first().scrollIntoViewIfNeeded()
  }, async () => {
    await observe()
    await delay(3000)
    await button("Preview rollback").hover()
    await delay(2500)
  })

  const settings = await labGraph(host.lab).request("GET", `${POLICIES}/${policyId}/settings`)
  if (!settings.value.some((/** @type {{ settingInstance?: { choiceSettingValue?: { value?: string } } }} */ s) => s.settingInstance?.choiceSettingValue?.value === SETTING + "_1")) {
    throw new Error("The remediated policy does not allow real-time monitoring.")
  }
}

/** @param {LiveCaptureOptions} options */
export function capture({ outputDir, signal }) {
  return captureLiveDesktopScenario({
    spec: scenario, outputDir, signal, setup, cleanup, runSteps,
    prepare: async host => {
      await onboardLabTenant(host, { licensed: true })
      await acceptChangeDisclaimer(host)
      await host.page.evaluate(() => { location.hash = "#/portal/frameworks/cis-benchmarks" })
      await host.page.getByRole("button", { name: "Start assessment" }).waitFor({ timeout: 60_000 })
    },
  })
}
