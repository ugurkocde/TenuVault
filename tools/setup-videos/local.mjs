#!/usr/bin/env node
/**
 * Records, checks and publishes the setup walkthrough videos on this machine. Nothing records in
 * GitHub Actions: run this when a video should be made.
 *
 *   node tools/setup-videos/local.mjs record FV-03 FV-04 ...   record, edit and verify into .video-runs/<run>/
 *   node tools/setup-videos/local.mjs check                    tool tests, all offline scenarios (16:9, plus 9:16 where defined), FV-01 parity
 *   node tools/setup-videos/local.mjs publish [run dir]        upload a reviewed run to Vercel Blob and update walkthroughs.json
 *   node tools/setup-videos/local.mjs secrets                  store the FV-01 and Blob credentials in the macOS keychain
 *
 * Recording runs in a Linux container (docker/Dockerfile) for the host's architecture, because the
 * engine needs Xvfb, x11grab, Landlock and the pinned Linux FFmpeg. OrbStack is the tested runtime on
 * Apple silicon; it also runs the x64 FFmpeg through Rosetta.
 * Publishing runs on the host and only changes docs-site/src/data/walkthroughs.json. Commit that
 * change in a pull request like any other docs change.
 *
 * Credentials live in the macOS keychain under the service "tenuvault-setup-videos", one item per
 * name below. Environment variables with the same names take precedence.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, "../..")
const RUNS = join(REPO, ".video-runs")
const MANIFEST = join(REPO, "docs-site/src/data/walkthroughs.json")
const KEYCHAIN_SERVICE = "tenuvault-setup-videos"
const AZURE_SECRETS = ["AZURE_RECORDER_CLIENT_ID", "AZURE_RECORDER_CLIENT_SECRET", "AZURE_RECORDER_TENANT_ID", "AZURE_RECORDER_SUBSCRIPTION_ID"]
const BLOB_SECRET = "BLOB_READ_WRITE_TOKEN"
// Live desktop scenarios sign the built app in to the lab tenant as a dedicated lab admin.
const LAB_SECRETS = ["AZURE_RECORDER_CLIENT_ID", "AZURE_RECORDER_CLIENT_SECRET", "AZURE_RECORDER_TENANT_ID", "TV_VIDEO_ADMIN_UPN", "TV_VIDEO_ADMIN_PASSWORD"]
const LAB_OPTIONAL_SECRETS = ["AZURE_RECORDER_SUBSCRIPTION_ID", "TV_VIDEO_LICENSE_KEY", "TV_VIDEO_CLIENT_ID", "TV_VIDEO_INSTALL_ID"]
// Landlock is unavailable under Rosetta, so the container always matches the host architecture.
const PLATFORM = process.arch === "arm64" ? "linux/arm64" : "linux/amd64"
const DOCKER_CANDIDATES = ["docker", "/Applications/OrbStack.app/Contents/MacOS/xbin/docker", `${process.env.HOME}/.orbstack/bin/docker`, "/usr/local/bin/docker"]

function fail(message) {
  console.error(message)
  process.exit(1)
}

function docker() {
  for (const candidate of DOCKER_CANDIDATES) {
    if (spawnSync(candidate, ["info", "--format", "{{.OSType}}"], { encoding: "utf8" }).stdout?.trim() === "linux") return candidate
  }
  fail("No running Docker engine found. Start OrbStack (brew install --cask orbstack) or another Docker runtime.")
}

function keychain(name) {
  if (process.env[name]) return process.env[name]
  if (process.platform !== "darwin") return undefined
  const result = spawnSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"], { encoding: "utf8" })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function image(dockerBin) {
  const hash = createHash("sha256")
  for (const file of ["docker/Dockerfile", "toolchain-lock.json"]) hash.update(readFileSync(join(HERE, file)))
  hash.update(PLATFORM)
  const tag = `tenuvault-setup-videos:${hash.digest("hex").slice(0, 12)}`
  if (spawnSync(dockerBin, ["image", "inspect", tag], { stdio: "ignore" }).status !== 0) {
    console.log(`Building ${tag}. The first build downloads the toolchain and takes a few minutes.`)
    const build = spawnSync(dockerBin, ["build", "--platform", PLATFORM, "-t", tag, "-f", join(HERE, "docker/Dockerfile"), HERE], { stdio: "inherit" })
    if (build.status !== 0) fail("The image build failed.")
  }
  return tag
}

function runContainer(args, { output, env = {} } = {}) {
  const dockerBin = docker()
  const tag = image(dockerBin)
  const mounts = ["-v", `${REPO}:/src:ro`, "-v", "tenuvault-setup-videos-npm:/root/.npm", "-v", "tenuvault-setup-videos-go:/root/go"]
  // In a git worktree, .git is a file pointing into the main repository's .git directory. Mount
  // that directory read-only at the same path so run.sh can list the tracked files.
  if (statSync(join(REPO, ".git")).isFile()) {
    const common = spawnSync("git", ["-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout?.trim()
    if (!common) fail("Could not find the git directory of this worktree.")
    mounts.push("-v", `${common}:${common}:ro`)
  }
  if (output) mounts.push("-v", `${output}:/output`)
  // Secrets reach the container through the environment of this process, never its arguments.
  const envFlags = Object.keys(env).flatMap(name => ["-e", name])
  const result = spawnSync(dockerBin, ["run", "--rm", "--init", "--platform", PLATFORM, "--shm-size=2g", ...mounts, ...envFlags, tag, ...args],
    { stdio: "inherit", env: { ...process.env, ...env } })
  return result.status ?? 1
}

async function record(ids) {
  if (!ids.length) fail("Name the scenarios to record, for example: local.mjs record FV-04 FV-05")
  for (const id of ids) if (!/^FV-\d{2}$/.test(id)) fail(`Invalid scenario ID: ${id}`)
  const env = {}
  const { findScenarioEntry } = await import("./scenarios/registry.mjs")
  if (ids.some(id => findScenarioEntry(id)?.spec.liveAdapter === "tenuvault-lab")) {
    for (const name of LAB_SECRETS) {
      const value = keychain(name)
      if (!value) fail(`Live lab scenarios need ${name} in the keychain service ${KEYCHAIN_SERVICE}.`)
      env[name] = value
    }
    for (const name of LAB_OPTIONAL_SECRETS) {
      const value = keychain(name)
      if (value) env[name] = value
    }
    // The organization license only verifies in a build that trusts the production license key. It is
    // public (every installer carries it); development builds use a placeholder without it.
    const publicKey = keychain("TV_VIDEO_LICENSE_PUBLIC_KEY")
    if (publicKey) env.TENUVAULT_LICENSE_PUBLIC_KEY = publicKey
  }
  if (ids.includes("FV-01")) {
    for (const name of AZURE_SECRETS) {
      const value = keychain(name)
      if (!value) fail(`FV-01 needs ${name}. Run: node tools/setup-videos/local.mjs secrets`)
      env[name] = value
    }
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-")
  const output = join(RUNS, stamp)
  mkdirSync(output, { recursive: true })
  const status = runContainer(["record", ...ids], { output, env })
  console.log(`\nRun folder: ${relative(REPO, output)}`)
  if (status !== 0) {
    console.log("Some scenarios failed. Only the ones with a walkthrough folder were verified.")
    process.exit(status)
  }
  console.log("Review each <id>/walkthrough (video, captions, poster) and <id>/review (embed stills), then publish it:")
  console.log(`  node tools/setup-videos/local.mjs publish ${relative(REPO, output)}`)
}

function latestRun() {
  if (!existsSync(RUNS)) return undefined
  const runs = readdirSync(RUNS).filter(name => statSync(join(RUNS, name)).isDirectory()).sort()
  return runs.length ? join(RUNS, runs.at(-1)) : undefined
}

async function publish(dirArg) {
  const run = dirArg ? resolve(REPO, dirArg) : latestRun()
  if (!run || !existsSync(run)) fail("No recorded run found. Record one first, or pass its folder.")
  const { DESCRIPTOR, blobClient, mergeManifest, publishWalkthrough, summary } = await import("./publish.mjs")
  const dirs = readdirSync(run).map(id => join(run, id, "walkthrough")).filter(dir => existsSync(join(dir, DESCRIPTOR))).sort()
  if (!dirs.length) fail(`No verified walkthroughs in ${run}.`)
  const token = keychain(BLOB_SECRET)
  if (!token) fail(`Publishing needs ${BLOB_SECRET} for the tenuvault-docs-videos store. Run: node tools/setup-videos/local.mjs secrets`)
  const blob = await blobClient(token)
  const entries = []
  for (const dir of dirs) entries.push(await publishWalkthrough({ dir, blob, fetchImpl: fetch }))
  const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : undefined
  const { writeFileSync } = await import("node:fs")
  writeFileSync(MANIFEST, JSON.stringify(mergeManifest(manifest, entries), null, 2) + "\n")
  console.log(summary(entries))
  console.log(`Updated ${relative(REPO, MANIFEST)}. Open a pull request with it to put the videos on the docs.`)
}

function secrets() {
  if (process.platform !== "darwin") fail("The keychain helper is macOS only. Set the variables in the environment instead.")
  console.log(`Each value is stored in the login keychain under "${KEYCHAIN_SERVICE}". Leave a prompt empty to keep the stored value.`)
  for (const name of [...AZURE_SECRETS, BLOB_SECRET, "TV_VIDEO_LICENSE_KEY"]) {
    // security prompts for the password itself (-w as the last argument), so the value never
    // appears in a process list or in this script.
    console.log(`\n${name}${keychain(name) ? " (stored)" : ""}`)
    const result = spawnSync("security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"], { stdio: "inherit" })
    if (result.status !== 0) console.log(`Kept ${name}.`)
  }
}

const [command, ...args] = process.argv.slice(2)
switch (command) {
  case "record": await record(args); break
  case "check": process.exit(runContainer(["check"]))
  case "publish": await publish(args[0]); break
  case "secrets": secrets(); break
  default:
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, ""))
    process.exit(command ? 1 : 0)
}
