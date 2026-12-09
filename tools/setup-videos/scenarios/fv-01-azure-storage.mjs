import { execFile } from "node:child_process"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { sha256File } from "../lib/timeline-editor.mjs"

/** @import { ScenarioSpec } from "../types.ts" */

const exec = promisify(execFile)
const baseName = "azure-storage-setup-v2"
const legacyEditor = "tools/setup-videos/edit-azure-storage-setup-v2.mjs"
const editorPath = resolve(import.meta.dirname, "../../..", legacyEditor)
const historicalEditorSha256 = "6ed1768fc1d78d739f63f4456419e182a41ed2a1e52aa779eca2d89f8b22d39b"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-01", slug: "fv-01-azure-storage", title: "Back up to Azure Storage",
  mode: "hybrid", theme: "legacy-navy", targetSeconds: [120, 180],
  sourceAnchors: [
    "tools/setup-videos/record-azure-storage-setup.mjs", legacyEditor,
    "tools/setup-videos/lib/portal-storage.mjs", "tools/setup-videos/lib/tenuvault-app.mjs",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated access check",
    transcriptLine: "The desktop access check shown uses simulated demo data.",
  },
  intro: { eyebrow: "TenuVault", title: "Back up to Azure Storage", subtitleLines: ["Create a storage account, grant access, and connect it to TenuVault."], durationSeconds: 4 },
  outro: { eyebrow: "TenuVault", title: "Azure Storage is connected", subtitleLines: [], durationSeconds: 5 },
  steps: [
    { id: "create-storage", action: "Create a resource group and storage account.", caption: "Create and configure a dedicated storage account.", ready: { text: "Storage deployment", timeoutMs: 15_000 }, resultProvenance: "live" },
    { id: "connect-storage", action: "Connect the storage account in desktop settings.", caption: "Choose storage in Settings and review the access check.", ready: { text: "Access confirmed", timeoutMs: 15_000 }, resultProvenance: "fixture" },
  ],
  posterStep: "create-storage",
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
