import { setTimeout as delay } from "node:timers/promises"
import { captureLiveDesktopScenario, waitBetweenSteps } from "../lib/live-electron-host.mjs"

/** @import { LiveCaptureOptions } from "./registry.mjs" */
/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** @param {string} role @param {string} name @param {number} [timeoutMs] @returns {ReadyAnchor} */
const ready = (role, name, timeoutMs = 30_000) => ({ role: { role, name }, timeoutMs, dismissHover: true })
// Every onboarding screen is one centred card.
const card = "div.rounded-3xl.bg-card"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-02",
  slug: "fv-02-onboarding",
  title: "Connect your first tenant",
  mode: "live",
  liveAdapter: "tenuvault-lab",
  theme: "app-charcoal-coral",
  // First launch offers the no-card Pro trial next to Connect your tenant.
  expectedPrompts: ["Try Pro free for 30 days, no card"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/ActivationScreen.tsx",
    "src/renderer/pages/OnboardingPage.tsx",
    "src/renderer/components/OnboardingSignIn.tsx",
    "src/renderer/components/ConnectTenantSetup.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Connect your first tenant",
    subtitleLines: ["Sign in, choose where backups go, and run the first backup."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Your tenant is protected",
    subtitleLines: ["Turn on weekly backups and save your recovery key next."], durationSeconds: 5,
  },
  steps: [
    {
      id: "welcome", chapter: "Welcome",
      caption: "On first launch, choose Connect your tenant.",
      action: "Show the welcome screen and its Connect your tenant button.",
      ready: ready("heading", "Welcome to TenuVault", 60_000),
      focus: { id: "welcome-card", selector: card, crop16x9: false, padding: 24 },
      holdSeconds: 1, resultProvenance: "live",
    },
    {
      id: "choose-connection", chapter: "Choose how to connect",
      caption: "Pick the TenuVault app, where an admin approves read access for backup.",
      action: "Compare the TenuVault app with your own app registration and show the exact permissions.",
      ready: ready("heading", "How do you want to connect?"),
      focus: { id: "connect-card", selector: card, crop16x9: true, padding: 32 },
      holdSeconds: 1.5, resultProvenance: "live",
    },
    {
      id: "sign-in", chapter: "Sign in with Microsoft",
      caption: "Sign in with Microsoft. The sign-in finishes in your browser.",
      action: "Start the Microsoft sign-in and wait for the browser.",
      ready: ready("heading", "Sign in with Microsoft"),
      focus: { id: "sign-in-card", selector: card, crop16x9: true, padding: 32 },
      holdSeconds: 1, resultProvenance: "live",
    },
    {
      id: "choose-storage", chapter: "Choose storage",
      caption: "Keep backups encrypted on this device, or in your own Azure storage account.",
      action: "Choose This device, encrypted, and show the backup folder.",
      ready: ready("heading", "Where should backups go?", 180_000),
      focus: { id: "storage-card", selector: card, crop16x9: true, padding: 32 },
      holdSeconds: 1.5, resultProvenance: "live",
    },
    {
      id: "first-backup", chapter: "Run the first backup",
      caption: "Start the first backup. It only reads your tenant.",
      action: "Start the first backup and follow its progress.",
      ready: ready("button", "Start first backup"),
      focus: { id: "backup-card", selector: card, crop16x9: true, padding: 32 },
      holdSeconds: 1, resultProvenance: "live",
    },
    {
      id: "backup-done", chapter: "First backup done",
      caption: "When the backup is done, set up weekly backups and save your recovery key.",
      action: "Show the finished first backup and its next steps.",
      ready: ready("heading", "Your first backup is done", 30_000),
      focus: { id: "done-card", selector: card, crop16x9: true, padding: 32 },
      holdSeconds: 2.5, resultProvenance: "live",
    },
  ],
  posterStep: "choose-storage",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  await step("welcome", undefined, async () => {
    await observe()
    await delay(1500)
    await button("Connect your tenant").hover()
    await delay(2000)
  })

  await step("choose-connection", () => click(button("Connect your tenant"), "Connect your tenant"), async () => {
    await observe()
    await delay(1500)
    await button("Choose TenuVault app").hover()
    await delay(1800)
    await button("Choose Your own app registration").hover()
    await delay(1500)
    await click(page.getByText("Show the exact permissions", { exact: true }), "Show the exact permissions")
    await observe()
    await delay(3000)
  })

  await step("sign-in", () => click(button("Choose TenuVault app"), "Choose the TenuVault app"), async () => {
    await observe()
    await delay(1800)
    await click(button("Sign in with Microsoft").first(), "Sign in with Microsoft")
    await page.getByText(/^(Finish signing in in your browser|Waiting for sign-in)/).first().waitFor({ timeout: 30_000 })
    await observe()
    await delay(2500)
  })
  // Microsoft's pages are completed off screen; the wait is never exported.
  await waitBetweenSteps(page, () => page.getByRole("heading", { name: "Where should backups go?" }).isVisible(), 180_000, "the sign-in")

  await step("choose-storage", undefined, async () => {
    await observe()
    await delay(1200)
    await click(page.getByRole("button", { name: /^This device, encrypted/ }), "Choose This device, encrypted")
    await observe()
    await delay(2200)
    await page.getByRole("button", { name: /^Your Azure storage account/ }).hover()
    await delay(1800)
  })

  await step("first-backup", undefined, async () => {
    await click(button("Start first backup"), "Start the first backup")
    await page.getByRole("heading", { name: "Your first backup" }).waitFor({ timeout: 60_000 })
    await observe()
    await delay(4000)
    await observe()
  })
  await waitBetweenSteps(page, () => page.getByRole("heading", { name: "Your first backup is done" }).isVisible(), 900_000, "the first backup")

  await step("backup-done", undefined, async () => {
    await observe()
    await delay(1500)
    await button("Turn on weekly backups").hover()
    await delay(1500)
    await button("Save your recovery key").hover()
    await delay(1500)
    const noThanks = button("No thanks")
    if (await noThanks.isVisible()) await click(noThanks, "Decline the anonymous setup results")
    await observe()
    await delay(1500)
  })
}

/** @param {LiveCaptureOptions} options */
export function capture({ outputDir, signal }) {
  return captureLiveDesktopScenario({ spec: scenario, outputDir, signal, prepare: async () => {}, runSteps })
}
