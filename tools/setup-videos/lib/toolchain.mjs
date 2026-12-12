import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, createReadStream, readFileSync } from "node:fs"
import { access, readFile, readdir, stat } from "node:fs/promises"
import { delimiter, join, resolve } from "node:path"
import { promisify } from "node:util"

/** @import { AppBuildIdentity, PinnedFonts } from "../types.ts" */

const exec = promisify(execFile)

/** @returns {typeof import("../toolchain-lock.json")} */
export function loadToolchainLock() {
  return JSON.parse(readFileSync(new URL("../toolchain-lock.json", import.meta.url), "utf8"))
}

/** @param {string} path */
async function hashFile(path) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

/** @param {string} command */
async function executablePath(command) {
  if (command.includes("/") || command.includes("\\")) return resolve(command)
  const suffixes = process.platform === "win32" && !command.toLowerCase().endsWith(".exe") ? [".exe", ""] : [""]
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    for (const suffix of suffixes) {
      const path = resolve(dir, command + suffix)
      try {
        await access(path, constants.X_OK)
        if ((await stat(path)).isFile()) return path
      } catch {
        // Continue looking in PATH.
      }
    }
  }
  throw new Error("Media executable was not found on PATH: " + command)
}

/**
 * @param {{ ffmpeg: string, ffprobe: string, enforcePin?: boolean } & (
 *   { captureBackend?: "x11grab", fonts: Pick<PinnedFonts, "regularSha256" | "boldSha256"> } |
 *   { captureBackend: "gdigrab", fonts?: Pick<PinnedFonts, "regularSha256" | "boldSha256"> }
 * )} options
 */
export async function verifyMediaToolchain({ ffmpeg, ffprobe, fonts, enforcePin = false, captureBackend = "x11grab" }) {
  const lock = loadToolchainLock()
  const mediaPin = lock.media.linuxX64
  const fontPin = lock.fonts.dejavuSans
  const [ffmpegPath, ffprobePath] = await Promise.all([executablePath(ffmpeg), executablePath(ffprobe)])
  const [ffmpegSha256, ffprobeSha256, ffmpegInfo, ffprobeInfo] = await Promise.all([
    hashFile(ffmpegPath), hashFile(ffprobePath), exec(ffmpegPath, ["-version"]), exec(ffprobePath, ["-version"]),
  ])
  const ffmpegVersion = ffmpegInfo.stdout.split(/\r?\n/, 1)[0].trim()
  const ffprobeVersion = ffprobeInfo.stdout.split(/\r?\n/, 1)[0].trim()
  const mediaPinned = ffmpegSha256 === mediaPin.ffmpegSha256 && ffprobeSha256 === mediaPin.ffprobeSha256
    && ffmpegVersion.startsWith(mediaPin.ffmpegVersionPrefix) && ffprobeVersion.startsWith(mediaPin.ffprobeVersionPrefix)
  const fontsPinned = fonts?.regularSha256 === fontPin.regularSha256 && fonts?.boldSha256 === fontPin.boldSha256
  if (enforcePin && (!mediaPinned || !fontsPinned)) {
    const mismatches = [
      ...(!mediaPinned ? ["FFmpeg/FFprobe"] : []),
      ...(!fontsPinned ? ["DejaVu Sans fonts"] : []),
    ]
    throw new Error("Toolchain lock mismatch: " + mismatches.join(", ") + ".")
  }

  const capabilities = [
    { list: "-devices", name: captureBackend, pattern: captureBackend === "gdigrab" ? /^\s*D\S*\s+gdigrab\s/m : /^\s*D\S*\s+x11grab\s/m },
    { list: "-encoders", name: "libx264", pattern: /^\s*V\S*\s+libx264\s/m },
    { list: "-filters", name: "drawtext", pattern: /^\s*(?:[.A-Z]+\s+)?drawtext\s/m },
  ]
  await Promise.all(capabilities.map(async ({ list, name, pattern }) => {
    const { stdout } = await exec(ffmpegPath, ["-hide_banner", list])
    if (!pattern.test(stdout)) throw new Error("FFmpeg is missing required support for " + name + ".")
  }))
  return { ffmpegVersion, ffprobeVersion, ffmpegSha256, ffprobeSha256, mediaPinned, fontsPinned, pinned: mediaPinned && fontsPinned }
}

/** @param {string} root @param {string} [prefix] @returns {Promise<string[]>} */
async function assetPaths(root, prefix = "") {
  const paths = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix + entry.name
    if (entry.isDirectory()) paths.push(...await assetPaths(root, path + "/"))
    else if (entry.isFile() || entry.isSymbolicLink() && (await stat(join(root, path))).isFile()) paths.push(path)
    else throw new Error("Renderer assets must contain regular files and directories.")
  }
  return paths
}

/** @param {string} repoRoot */
async function gitIdentity(repoRoot) {
  const git = { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 }
  const head = await exec("git", ["rev-parse", "HEAD"], git).catch(() => undefined)
  if (!head) return { gitCommit: "unknown", gitDirty: false }
  const status = await exec("git", ["status", "--porcelain"], git)
  return { gitCommit: head.stdout.trim(), gitDirty: !!status.stdout.trim() }
}

/** @param {string} repoRoot @returns {Promise<AppBuildIdentity>} */
export async function computeAppBuildIdentity(repoRoot) {
  const root = resolve(repoRoot)
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  if (typeof version !== "string" || !version.trim()) throw new Error("App package version is missing.")
  const assets = join(root, "out/renderer/assets")
  const [mainEntrySha256, preloadEntrySha256, rendererIndexSha256, git, paths] = await Promise.all([
    hashFile(join(root, "out/main/index.js")),
    hashFile(join(root, "out/preload/index.cjs")),
    hashFile(join(root, "out/renderer/index.html")),
    gitIdentity(root),
    assetPaths(assets),
  ])
  const assetHash = createHash("sha256")
  for (const path of paths.sort()) {
    assetHash.update(path + ":" + await hashFile(join(assets, path)) + "\n")
  }
  return {
    packageVersion: version, ...git, mainEntrySha256, preloadEntrySha256, rendererIndexSha256,
    rendererAssetsSha256: assetHash.digest("hex"),
  }
}
