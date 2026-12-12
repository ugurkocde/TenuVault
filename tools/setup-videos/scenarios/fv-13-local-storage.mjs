import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadLocalStorageFixture as loadFixture } from "../lib/fixtures/local-storage.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const archiveReviewTitle = "Review backup archive (staged)"
const storagePanel = '#settings-storage'

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-13",
  slug: "fv-13-local-storage",
  title: "Local encrypted storage and recovery",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "local-storage",
  expectedDialogs: [archiveReviewTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["find-save-recovery-bundle", "preview-recovery-key-form", "review-staged-archive"],
  },
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/components/RecoveryKeyNotice.tsx",
    "src/renderer/components/RecoveryKeyImport.tsx",
    "src/main/index.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated storage",
    transcriptLine: "Silent walkthrough with simulated storage settings and a staged archive review. No folder changed, no recovery key was used or saved, and no archive was imported.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Local encrypted storage and recovery",
    subtitleLines: ["Find the backup folder, recovery key controls, and archive review."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Keep the matching recovery bundle",
    subtitleLines: ["Store it securely and review the source of any archive before importing."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the tenant identity in the fixed desktop switcher.",
  }],
  steps: [
    {
      id: "open-local-storage", chapter: "Storage and recovery",
      caption: "In Settings, open Storage and recovery. TenuVault encrypts each local backup file with AES-256-GCM.",
      action: "Show the local storage settings and encryption description.",
      ready: ready("heading", "Backups on this device"),
      focus: { id: "local-backup-header", selector: `${storagePanel} div:has(> h3:text-is("Backups on this device"))`, padding: 26 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-local-folder", chapter: "Local backup folder",
      caption: "Change folder chooses where TenuVault looks for local backups. Move existing backup files separately to keep them visible.",
      action: "Point out the demo backup folder and the Change folder control.",
      ready: ready("button", "Change folder"),
      focus: { id: "backup-folder-control", selector: `${storagePanel} div:has(> p:text-is("Folder"))`, padding: 26 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-save-recovery-bundle", chapter: "Save the recovery bundle",
      caption: "Save recovery key prepares a bundle with this device’s current and previous keys. Keep it in a safe place, such as a password manager.",
      action: "Show the synthetic fingerprint and point to Save recovery key.",
      ready: ready("button", "Save recovery key"),
      focus: { id: "recovery-key-actions", selector: `${storagePanel} div:has(> #save-recovery-key)`, padding: 72 },
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "preview-recovery-key-form", chapter: "Review recovery key import",
      caption: "Import a recovery key opens a form for a matching bundle. Import makes that key active for new backups and keeps earlier keys readable.",
      action: "Open the recovery key form and leave its input empty.",
      ready: ready("textbox", "Recovery key"),
      focus: { id: "recovery-key-import", selector: `${storagePanel} div:has(> textarea[aria-label="Recovery key"])`, padding: 28 },
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "find-archive-import", chapter: "Find archive import",
      caption: "Import backup archive opens the file picker for a ZIP or TAR backup. The next scene stages the review you would see after selecting a file.",
      action: "Point to the archive import control with the file picker off-screen.",
      ready: ready("button", "Import backup archive"),
      focus: { id: "archive-import-control", selector: `${storagePanel} button:text-is("Import backup archive")`, padding: 32 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-staged-archive", chapter: "Review before importing locally",
      caption: "In this staged review, check the source tenant, backup ID, and SHA-256. A trusted archive can be imported for offline preview without applying policy changes.",
      action: "Show a labeled, read-only example of the native archive review.",
      ready: ready("dialog", archiveReviewTitle),
      focus: { id: "staged-archive-review", selector: "dialog#fv13-archive-review[open]", crop16x9: true, padding: 36 },
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-local-storage",
}

/** @param {import("playwright").Locator} importButton */
async function stageArchiveReview(importButton) {
  await importButton.evaluate(button => {
    // The production confirmation follows file selection in Electron main. Keep
    // this example in the renderer so the native picker and import handler stay idle.
    button.addEventListener("click", event => {
      event.preventDefault()
      event.stopImmediatePropagation()
      const dialog = document.createElement("dialog")
      dialog.id = "fv13-archive-review"
      dialog.setAttribute("aria-labelledby", "fv13-archive-title")
      dialog.style.cssText = "margin:auto;width:540px;padding:28px;border:1px solid #d6d3d1;border-radius:20px;background:#fff;color:#161514;box-shadow:0 12px 48px #16151440"
      dialog.innerHTML = `
        <p style="font-size:13px;font-weight:600;color:#9c361e">Staged preview · Sample data</p>
        <h2 id="fv13-archive-title" style="font-size:23px;font-weight:600;margin:8px 0">Review backup archive (staged)</h2>
        <p style="font-weight:600">Import 12 policy snapshots?</p>
        <dl style="margin:14px 0;font-size:14px;line-height:1.55">
          <div><dt style="display:inline;font-weight:600">Source tenant</dt> <dd style="display:inline">Demo tenant</dd></div>
          <div><dt style="display:inline;font-weight:600">Backup ID</dt> <dd style="display:inline">demo-backup-dec-08</dd></div>
          <div><dt style="display:inline;font-weight:600">SHA-256</dt> <dd style="overflow-wrap:anywhere;font-family:monospace">${"0a13c6b7".repeat(8)}</dd></div>
        </dl>
        <p style="font-size:14px">The archive declares its source and is unsigned. Use a file from a trusted source. Importing would encrypt the snapshots on this device.</p>
        <form method="dialog" style="display:flex;justify-content:flex-end;gap:12px;margin-top:20px">
          <button type="submit" style="border:1px solid #d6d3d1;border-radius:18px;padding:6px 14px">Close preview</button>
          <button type="button" disabled style="color:#57534e;border-radius:18px;background:#f5f5f4;padding:6px 14px">Import locally</button>
        </form>`
      dialog.addEventListener("close", () => dialog.remove(), { once: true })
      document.body.append(dialog)
      dialog.showModal()
    }, { capture: true, once: true })
  })
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const panel = page.locator(storagePanel)
  const folder = panel.getByRole("button", { name: "Change folder", exact: true })
  const saveKey = panel.getByRole("button", { name: "Save recovery key", exact: true })
  const openKeyForm = panel.getByRole("button", { name: "Import a recovery key", exact: true })
  const archive = panel.getByRole("button", { name: "Import backup archive", exact: true })

  await step("open-local-storage", undefined, async () => {
    await page.getByRole("link", { name: "Storage and recovery", exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
    await panel.getByText("TenuVault Demo Backups", { exact: true }).waitFor()
    await delay(7400)
  })
  await step("find-local-folder", () => smoothScrollTo(page, folder), async () => {
    await observe()
    await smoothScrollTo(page, folder)
    await delay(7300)
  })
  await step("find-save-recovery-bundle", () => smoothScrollTo(page, saveKey), async () => {
    await panel.getByText("DEMO-BACKUP-KEY", { exact: true }).waitFor()
    await observe()
    await smoothScrollTo(page, saveKey)
    await delay(7300)
  })
  await step("preview-recovery-key-form", async () => {
    await click(openKeyForm, "Open the empty recovery key form")
    await smoothScrollTo(page, panel.getByRole("textbox", { name: "Recovery key", exact: true }))
  }, async () => {
    const form = panel.getByRole("textbox", { name: "Recovery key", exact: true })
    if (await form.inputValue() !== "" || await panel.getByRole("button", { name: "Import", exact: true }).isEnabled()) {
      throw new Error("The preview requires an empty recovery key form with import disabled.")
    }
    await delay(7800)
  })
  await step("find-archive-import", async () => {
    await click(openKeyForm, "Close the empty recovery key form")
    await smoothScrollTo(page, archive)
  }, async () => {
    await smoothScrollTo(page, archive)
    await delay(7200)
  })
  await step("review-staged-archive", async () => {
    await stageArchiveReview(archive)
    await click(archive, "Show the staged archive review without opening a file")
  }, async () => {
    const dialog = page.getByRole("dialog", { name: archiveReviewTitle })
    if (await dialog.getByRole("button", { name: "Import locally", exact: true }).isEnabled()) {
      throw new Error("Import must remain disabled in the staged archive review.")
    }
    await delay(8300)
  })
}
