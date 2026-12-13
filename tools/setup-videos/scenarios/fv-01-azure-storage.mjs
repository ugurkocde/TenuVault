import { execFile } from "node:child_process"
import { stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { captureAzureStorageScenario } from "../lib/azure-storage-capture.mjs"
import { loadAzureStorageFixture } from "../lib/fixtures/azure-storage.mjs"
import { sha256File } from "../lib/timeline-editor.mjs"

/** @import { MaskAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */
/** @import { AzureStorageContext } from "../lib/azure-storage-capture.mjs" */

const exec = promisify(execFile)
const baseName = "azure-storage-setup-v2"
const legacyEditor = "tools/setup-videos/edit-azure-storage-setup-v2.mjs"
const editorPath = resolve(import.meta.dirname, "../../..", legacyEditor)
// Re-pinned on Dec 13, 2026 after removing the demo badge, caption line and transcript line.
const historicalEditorSha256 = "552221b6f63ac80c38e572e69ae4230d8b9ce5b8f8311319ec3ced16ff8d2c67"

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const storageDialog = "Backup storage for Contoso"

/** @type {MaskAnchor} */
const portalAccount = {
  // The Portal can render more than one avatar menu node. Cover every visible one.
  id: "portal-account-menu", selector: ".fxs-avatarmenu", required: true, padding: 6, allowMultiple: true,
  reason: "Cover the signed-in Azure account and directory in the Portal top bar.",
}
/** @type {MaskAnchor} */
const desktopTenant = {
  id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
  required: true, padding: 3, reason: "Cover the tenant identity in the fixed desktop switcher.",
}

// Portal anchors match case-insensitively (see waitForPortalReady). Each step's prepare
// has already proven which blade is open, so these confirm that it finished loading.
/** @param {string} text @returns {ReadyAnchor} */
function portalReady(text) {
  return { text, timeoutMs: 45_000, stableMs: 400 }
}

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function desktopReady(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-01", slug: "fv-01-azure-storage", title: "Back up to Azure Storage",
  mode: "hybrid", theme: "app-charcoal-coral", targetSeconds: [120, 180],
  liveAdapter: "azure-portal", fixture: "azure-storage-access",
  expectedDialogs: [storageDialog],
  verticalCut: {
    enabled: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["review-and-create", "connect-storage", "save-storage"],
  },
  sourceAnchors: [
    "tools/setup-videos/lib/azure-storage-capture.mjs", "tools/setup-videos/lib/portal-storage.mjs",
    "tools/setup-videos/lib/azure-env.mjs", "tools/setup-videos/lib/fixtures/azure-storage.mjs",
    "src/renderer/pages/SettingsPage.tsx", "src/renderer/components/StorageChooser.tsx",
    "tools/setup-videos/record-azure-storage-setup.mjs", legacyEditor,
  ],
  intro: {
    eyebrow: "TenuVault", title: "Back up to Azure Storage",
    subtitleLines: ["Create a storage account, grant access, and connect it to TenuVault."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault", title: "Azure Storage is connected",
    subtitleLines: ["New backups for this tenant now go to your storage account."], durationSeconds: 5,
  },
  steps: [
    {
      id: "create-resource-group", chapter: "Create a resource group",
      caption: "In the Azure Portal, create a dedicated resource group for TenuVault backups in your subscription.",
      action: "Fill the subscription, name, region and ownership tag, then create the resource group.",
      ready: portalReady("Review + create"), masks: [portalAccount], holdSeconds: 1, resultProvenance: "live",
    },
    {
      id: "storage-basics", chapter: "Create the storage account",
      caption: "Create a storage account in that group with Azure Blob Storage, Standard performance and locally redundant storage.",
      action: "Fill the storage account Basics tab.",
      ready: portalReady("Storage account name"), masks: [portalAccount], holdSeconds: 1, resultProvenance: "live",
    },
    {
      id: "storage-security", chapter: "Secure the storage account",
      caption: "Keep the Hot tier, turn on seven-day soft delete, require HTTPS and TLS 1.2, and turn off anonymous access and shared keys.",
      action: "Set the Advanced, Data protection and Security tabs.",
      ready: portalReady("Data protection"), masks: [portalAccount], holdSeconds: 1, resultProvenance: "live",
    },
    {
      id: "review-and-create", chapter: "Review and create",
      caption: "Review the settings, then create the storage account.",
      action: "Show the validated review and select Create.",
      ready: { role: { role: "button", name: "Create" }, timeoutMs: 45_000, stableMs: 400 },
      masks: [portalAccount], holdSeconds: 1, verticalHoldSeconds: 2, resultProvenance: "live",
    },
    {
      id: "assign-storage-roles", chapter: "Grant access to the admin group",
      caption: "On the storage account, assign Storage Blob Data Contributor and Reader to the TenuVault Intune Admins group.",
      action: "Add both role assignments in Access control (IAM) and show them in the list.",
      ready: portalReady("Role assignments"), masks: [portalAccount], holdSeconds: 2, resultProvenance: "live",
    },
    {
      id: "connect-storage", chapter: "Connect TenuVault",
      caption: "In TenuVault, open Settings, Sign-in, then Change storage. Choose the storage account and select Check access.",
      action: "Choose Azure storage, select the new account and check access.",
      ready: desktopReady("dialog", storageDialog),
      focus: { id: "storage-dialog", selector: '[role="dialog"]', padding: 24 },
      masks: [desktopTenant], holdSeconds: 1, verticalHoldSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "save-storage", chapter: "Save the storage choice",
      caption: "Save the choice. New backups for this tenant go to the storage account.",
      action: "Save the storage choice and show it in the tenant list.",
      ready: desktopReady("button", "Access confirmed"),
      focus: { id: "tenant-storage-row", selector: '[id^="sign-in-"]', padding: 24 },
      masks: [desktopTenant], holdSeconds: 2, verticalHoldSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "storage-security",
}

/** @param {AzureStorageContext} context */
export async function runSteps({ step, observe, portal, showDesktop, storageAccountName }) {
  await step("create-resource-group", portal.resourceGroup.prepare, portal.resourceGroup.perform)
  await step("storage-basics", portal.basics.prepare, portal.basics.perform)
  await step("storage-security", portal.security.prepare, portal.security.perform)
  await step("review-and-create", portal.review.prepare, portal.review.perform)
  await step("assign-storage-roles", portal.roles.prepare, portal.roles.perform)

  /** @type {Awaited<ReturnType<AzureStorageContext["showDesktop"]>> | undefined} */
  let desktop
  const app = () => {
    if (!desktop) throw new Error("The TenuVault window is not open.")
    return desktop
  }
  const dialog = () => app().page.getByRole("dialog", { name: storageDialog })
  await step("connect-storage", async () => {
    desktop = await showDesktop()
    const { page, click } = desktop
    await page.getByRole("link", { name: "Sign-in", exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
    await click(page.getByRole("button", { name: "Change storage", exact: true }), "Open Change storage")
  }, async () => {
    const { page, click } = app()
    await click(dialog().getByRole("button", { name: /^Your Azure storage account/ }), "Choose Azure storage")
    const select = dialog().getByRole("combobox", { name: "Storage account", exact: true })
    await select.locator("option").filter({ hasText: storageAccountName }).waitFor({ state: "attached" })
    await smoothScrollTo(page, select)
    await select.selectOption(storageAccountName)
    await delay(1200)
    await click(dialog().getByRole("button", { name: "Check access", exact: true }), "Check access to the storage account")
    await dialog().getByRole("button", { name: "Access confirmed", exact: true }).waitFor()
    await observe()
    await delay(3000)
  })
  await step("save-storage", undefined, async () => {
    const { page, click } = app()
    await click(dialog().getByRole("button", { name: "Save", exact: true }), "Save the storage choice")
    await dialog().waitFor({ state: "hidden" })
    await page.getByText("Backups: " + storageAccountName, { exact: false }).waitFor()
    await delay(3000)
  })
}

/** @param {{ outputDir: string, location?: string, resourceGroup?: string, signal?: AbortSignal }} options */
export function capture(options) {
  return captureAzureStorageScenario({ ...options, spec: scenario, loadFixture: loadAzureStorageFixture, runSteps })
}

/** @param {{ videoDir?: string }} [options] */
export async function checkFv01PrivateParity({ videoDir = join(homedir(), "tenuvault-videos") } = {}) {
  if (await sha256File(editorPath) !== historicalEditorSha256) throw new Error("FV-01 historical editor SHA-256 changed.")
  const video = resolve(videoDir, baseName + ".mp4")
  const metadata = await stat(video).catch(error => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!metadata) return { editorIntact: true, exportPresent: false }
  if (!metadata.isFile()) throw new Error("FV-01 historical MP4 is not a regular file.")
  const companions = [".vtt", ".srt", "-chapters.txt", "-transcript.md", "-poster.png"]
  await Promise.all(companions.map(async suffix => {
    const filename = baseName + suffix
    const info = await stat(resolve(videoDir, filename)).catch(error => {
      if (error.code === "ENOENT") throw new Error("Missing FV-01 companion " + filename)
      throw error
    })
    if (!info.isFile() || !info.size) throw new Error("Invalid FV-01 companion " + filename)
  }))
  const { stdout } = await exec(process.env.FFPROBE_PATH ?? "ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,avg_frame_rate:chapter=id", "-of", "json", video])
  const { streams, chapters } = JSON.parse(stdout)
  const videoStreams = streams.filter((/** @type {{ codec_type?: string }} */ stream) => stream.codec_type === "video")
  const [stream] = videoStreams
  if (videoStreams.length !== 1 || stream.width !== 1920 || stream.height !== 1080 || stream.r_frame_rate !== "30/1"
      || stream.avg_frame_rate !== "30/1" || stream.codec_name !== "h264" || stream.pix_fmt !== "yuv420p"
      || streams.some((/** @type {{ codec_type?: string }} */ stream) => stream.codec_type === "audio") || chapters.length) {
    throw new Error("FV-01 private MP4 failed the historical v2 format contract.")
  }
  return { editorIntact: true, exportPresent: true }
}
