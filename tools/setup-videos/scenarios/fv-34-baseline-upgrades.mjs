import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { loadGovernanceFixture } from "../lib/fixtures/governance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

export const loadFixture = () => loadGovernanceFixture("/portal/changes/baseline-upgrades")

const installed = 'section[aria-label="Installed baselines"]'
const upgradeCard = 'section[aria-label="Upgrade"]'
const defender = `${upgradeCard} ul[aria-label="Policies"] > li:has-text("Win - OIB - Defender Antivirus")`
const changeSet = `${upgradeCard} div.rounded-3xl:has(section[aria-label="Operations"])`
const applyTitle = "Apply this change set"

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
  id: "FV-34",
  slug: "fv-34-baseline-upgrades",
  title: "Upgrade a baseline and keep your customizations",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance",
  expectedDialogs: [applyTitle],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/features/baseline-upgrades/BaselineUpgradesTab.tsx",
    "src/renderer/features/baseline-upgrades/UpgradeDetail.tsx",
    "src/renderer/features/shared/ChangeSetFlow.tsx",
    "src/renderer/features/shared/ConfirmWriteDialog.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Upgrade a baseline safely",
    subtitleLines: ["Compare three ways, resolve conflicts, and apply through a reviewed change set."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Your customizations stay",
    subtitleLines: ["Settings only you changed are kept. Conflicts wait for your decision before anything is written."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-installed-baseline", chapter: "Installed baseline",
      caption: "In Changes, Baseline upgrades lists the installed OpenIntuneBaseline version and how often you customized it.",
      action: "Read the installed baseline and check for a newer release.",
      ready: ready(`${installed}:has-text("OpenIntuneBaseline Windows v3.5")`), focus: focus("installed-baselines", installed),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "compare-release", chapter: "Three-way comparison",
      caption: "Compare with v3.6 checks the installed version, your tenant and the new release against each other.",
      action: "Compare with the new release and read the policy results.",
      ready: ready(`${upgradeCard}:has-text("1 to resolve")`), focus: focus("upgrade-policies", upgradeCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "resolve-conflict", chapter: "Resolve a conflict",
      caption: "Expand a policy to see each setting. Your own changes are kept; a conflicting edit needs your choice.",
      action: "Keep the tenant value for the conflicting setting and save the resolution.",
      ready: ready(`${defender}:has(select[aria-label="Choose value"])`), focus: focus("upgrade-settings", defender, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "review-change-set", chapter: "Review the change set",
      caption: "Create change set lists every policy update. Review it against the live tenant, then approve it.",
      action: "Create the change set, review the live diff, and approve it.",
      ready: ready(`${changeSet}:has-text("Operations (2)")`), focus: focus("upgrade-change-set", changeSet, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "apply-change-set", chapter: "Apply and verify",
      caption: "Apply to tenant names the target tenant and asks you to confirm before anything is written.",
      action: "Open the apply confirmation and confirm the write.",
      ready: { role: { role: "heading", name: applyTitle }, timeoutMs: 12_000, dismissHover: true },
      focus: focus("apply-change-set", '[role="dialog"]', 36), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-results", chapter: "Verified results",
      caption: "The policies are backed up first, then written and read back. Each operation shows its verified result.",
      action: "Read the verified operations and the pre-change evidence.",
      ready: ready(`${changeSet}:has-text("Pre-change evidence")`), focus: focus("upgrade-results", changeSet, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "resolve-conflict",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const installedCard = page.locator(installed)
  const upgrade = page.locator(upgradeCard)
  const defenderPolicy = page.locator(defender)
  const flow = page.locator(changeSet)
  const dialog = page.getByRole("dialog", { name: applyTitle })

  await step("read-installed-baseline", undefined, async () => {
    await page.getByRole("heading", { name: "Changes", exact: true }).first().waitFor()
    await smoothScrollTo(page, installedCard.getByText(/Customization version 3/))
    await observe()
    await delay(3200)
    await click(installedCard.getByRole("button", { name: "Check the latest OpenIntuneBaseline version", exact: true }), "Check for a newer release")
    await installedCard.getByRole("button", { name: "Compare with v3.6", exact: true }).waitFor()
    await observe()
    await delay(2800)
  })

  await step("compare-release", async () => {
    await click(installedCard.getByRole("button", { name: "Compare with v3.6", exact: true }), "Compare with the v3.6 release")
    await smoothScrollTo(page, upgrade)
  }, async () => {
    await observe()
    await delay(3000)
    await smoothScrollTo(page, upgrade.getByText(/Assignments are never changed by an upgrade/))
    await observe()
    await delay(2800)
  })

  await step("resolve-conflict", async () => {
    await click(defenderPolicy.getByRole("button").first(), "Expand the Defender Antivirus policy")
    await smoothScrollTo(page, defenderPolicy.locator("table"))
  }, async () => {
    await observe()
    await delay(3200)
    await smoothScrollTo(page, defenderPolicy.getByText("your customization, kept", { exact: true }))
    await observe()
    await delay(2600)
    const choice = defenderPolicy.getByRole("combobox", { name: "Choose value" })
    await smoothScrollTo(page, choice)
    await choice.selectOption("local")
    await observe()
    await delay(2000)
    await click(upgrade.getByRole("button", { name: "Save resolutions", exact: true }), "Save the resolution")
    await upgrade.getByRole("button", { name: "Create change set", exact: true }).and(page.locator(":enabled")).waitFor()
    await observe()
    await delay(2400)
  })

  await step("review-change-set", async () => {
    await click(upgrade.getByRole("button", { name: "Create change set", exact: true }), "Create the change set")
    await smoothScrollTo(page, flow)
  }, async () => {
    await observe()
    await delay(2600)
    await click(flow.getByRole("button", { name: /Win - OIB - Defender Antivirus/ }), "Show the Defender update")
    await smoothScrollTo(page, flow.getByText("Send all samples automatically", { exact: false }).first())
    await observe()
    await delay(2800)
    await click(flow.getByRole("button", { name: "Review against the live tenant", exact: true }), "Review against the live tenant")
    const approve = flow.getByRole("button", { name: "Approve this content and target state", exact: true })
    await approve.waitFor()
    await smoothScrollTo(page, approve)
    await observe()
    await delay(2600)
    await click(approve, "Approve the change set")
    await flow.getByText(/^Approved by Contoso Admin/).waitFor()
    await smoothScrollTo(page, flow.getByRole("button", { name: "Apply to tenant", exact: true }))
    await observe()
    await delay(2600)
  })

  await step("apply-change-set", () => click(flow.getByRole("button", { name: "Apply to tenant", exact: true }), "Apply to the tenant"), async () => {
    await observe()
    await delay(2800)
    await click(dialog.getByRole("checkbox"), "Confirm the write")
    await observe()
    await delay(2200)
  })

  await step("read-results", async () => {
    await click(dialog.getByRole("button", { name: "Back up and apply", exact: true }), "Back up and apply")
    await dialog.waitFor({ state: "hidden" })
    await flow.getByText("Pre-change evidence", { exact: true }).waitFor()
  }, async () => {
    await smoothScrollTo(page, flow.getByRole("button", { name: /Win - OIB - Device Security/ }))
    await observe()
    await delay(3000)
    await smoothScrollTo(page, flow.getByText("Pre-change evidence", { exact: true }))
    await observe()
    await delay(3000)
  })
}
