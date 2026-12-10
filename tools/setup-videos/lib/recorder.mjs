import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { childEnvironment, SetupError } from "./azure-env.mjs"

export const WIDTH = 1920
export const HEIGHT = 1080
const run = promisify(execFile)

async function executable(name, override) {
  const candidates = override ? [resolve(override)] : [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => join(dir, name)),
    join(homedir(), ".local", "bin", name),
  ]
  for (const candidate of candidates) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate
  }
  throw new SetupError(`${name} is unavailable. Check PATH or set ${name.toUpperCase()}_PATH.`)
}

export async function findVideoTools() {
  const ffmpeg = await executable("ffmpeg", process.env.FFMPEG_PATH)
  const sibling = join(dirname(ffmpeg), "ffprobe")
  const ffprobe = process.env.FFPROBE_PATH ? await executable("ffprobe", process.env.FFPROBE_PATH)
    : await access(sibling, constants.X_OK).then(() => sibling, () => executable("ffprobe"))
  return { ffmpeg, ffprobe }
}

function listenForExit(process) {
  return new Promise(resolve => {
    process.once("error", () => resolve(null))
    process.once("exit", code => resolve(code))
  })
}

async function settleWithin(stopped, timeout) {
  const timer = new AbortController()
  try {
    return await Promise.race([stopped.then(code => ({ code })), delay(timeout, undefined, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}

export async function startDisplay() {
  const directory = await mkdtemp(join(tmpdir(), "tenuvault-x11-"))
  try {
    for (let number = 99; number <= 120; number++) {
      const display = `:${number}`
      const authority = join(directory, `authority-${number}`)
      const env = childEnvironment({ DISPLAY: display, XAUTHORITY: authority })
      const [lock, socket] = await Promise.all([
        access(`/tmp/.X${number}-lock`).then(() => true, () => false),
        access(`/tmp/.X11-unix/X${number}`).then(() => true, () => false),
      ])
      if (lock || socket) continue
      await writeFile(authority, "", { mode: 0o600 })
      // Feed the X11 cookie over stdin so it does not appear in argv.
      const xauth = spawn("xauth", ["-q", "-f", authority], { stdio: ["pipe", "ignore", "ignore"], env })
      const xauthExit = listenForExit(xauth)
      xauth.stdin.on("error", () => {})
      xauth.stdin.end(`add ${display} MIT-MAGIC-COOKIE-1 ${randomBytes(16).toString("hex")}\n`)
      if (await xauthExit !== 0) throw new SetupError("Could not configure X11 authentication. Install xauth.")
      const server = spawn("Xvfb", [display, "-screen", "0", `${WIDTH}x${HEIGHT}x24`, "-nolisten", "tcp", "-auth", authority], { env, stdio: "ignore", detached: true })
      const stopped = listenForExit(server)
      let exited = false
      void stopped.then(() => { exited = true })
      const stopServer = async () => {
        if (!exited) server.kill("SIGTERM")
        if (!await settleWithin(stopped, 3000)) {
          server.kill("SIGKILL")
          await stopped
        }
      }
      for (let poll = 0; poll < 30 && !exited; poll++) {
        const ready = await run("xset", ["q"], { env, timeout: 1000 }).then(() => true, () => false)
        if (ready && !exited) return { display, env, async stop() { await stopServer(); await rm(directory, { force: true, recursive: true }) } }
        await delay(100)
      }
      await stopServer()
    }
  } catch (error) {
    await rm(directory, { force: true, recursive: true })
    throw error
  }
  await rm(directory, { force: true, recursive: true })
  throw new SetupError("Could not start Xvfb on displays :99 through :120. Check Xvfb, xauth, and xset.")
}

export async function startRecording({ display, env, fps, outputPath, ffmpeg, trackFrames = false }) {
  const recorder = spawn(ffmpeg, [
    "-hide_banner", "-loglevel", trackFrames ? "info" : "error", "-n",
    ...(trackFrames ? ["-copyts", "-nostats", "-stats_period", "0.1"] : []),
    "-f", "x11grab", "-framerate", String(fps), "-video_size", `${WIDTH}x${HEIGHT}`, "-draw_mouse", "0", "-i", `${display}.0+0,0`,
    // Keep x11grab's absolute microsecond PTS for the clock, then assign each grab
    // one output frame on the editor's fixed-rate timeline.
    ...(trackFrames ? ["-vf", `showinfo=checksum=0,settb=1/${fps},setpts=N`, "-fps_mode", "passthrough", "-tune", "zerolatency"] : []),
    "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    "-progress", "pipe:1", outputPath,
  ], { env, stdio: ["pipe", "pipe", trackFrames ? "pipe" : "ignore"], detached: true })
  const stopped = listenForExit(recorder)
  recorder.stdin.on("error", () => {})
  const launch = performance.now()
  let ready
  const started = new Promise(resolve => { ready = resolve })
  let written = 0
  let capturedFrame = -1
  let capturedAtUs = 0
  const pending = new Map()
  const confirmFrames = () => {
    while (capturedFrame + 1 < written && pending.has(capturedFrame + 1)) {
      capturedFrame++
      capturedAtUs = pending.get(capturedFrame)
      pending.delete(capturedFrame)
    }
  }
  if (trackFrames) {
    createInterface({ input: recorder.stderr }).on("line", line => {
      const sample = /^\[Parsed_showinfo_0 @ [^\]]+\]\s+n:\s*(\d+)\s+pts:\s*(\d+)\s/.exec(line)
      if (!sample) return
      pending.set(Number(sample[1]), Number(sample[2]))
      confirmFrames()
    })
  }
  let exited = false
  void stopped.then(() => { exited = true })
  const waitForFrame = async (timeoutMs = 5000) => {
    const afterUs = Date.now() * 1000
    const deadline = performance.now() + timeoutMs
    while (!exited && performance.now() < deadline) {
      if (capturedAtUs > afterUs) return capturedFrame
      await delay(25)
    }
    if (exited) throw new SetupError("ffmpeg exited while waiting for a captured frame.")
    throw new SetupError("Timed out waiting for ffmpeg to write a newly captured frame.")
  }
  let buffer = ""
  recorder.stdout.setEncoding("utf8").on("data", chunk => {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop()
    for (const line of lines) {
      if (trackFrames) {
        const progress = /^frame=\s*(\d+)$/.exec(line)
        if (progress) {
          written = Number(progress[1])
          confirmFrames()
        }
      }
      const match = /^out_time_us=(\d+)$/.exec(line)
      if (!match || Number(match[1]) <= 0) continue
      ready(true)
    }
  })
  let stopTask
  const stop = () => {
    stopTask ??= (async () => {
      recorder.stdin.end("q\n")
      const graceful = await settleWithin(stopped, 12_000)
      if (graceful) {
        if (graceful.code !== 0) throw new SetupError("ffmpeg exited before finalizing the recording.")
        return
      }
      recorder.kill("SIGINT")
      const fallback = await settleWithin(stopped, 5000)
      if (fallback && (fallback.code === 0 || fallback.code === 255)) return
      if (!fallback) {
        recorder.kill("SIGKILL")
        await stopped
      }
      throw new SetupError("ffmpeg could not finalize the recording after SIGINT.")
    })()
    return stopTask
  }
  const startup = new AbortController()
  const active = await Promise.race([started, stopped.then(() => false), delay(20_000, false, { signal: startup.signal })])
  startup.abort()
  if (!active) {
    await stop().catch(() => {})
    throw new SetupError("ffmpeg could not start capturing the Xvfb display.")
  }
  return {
    stop,
    timestamp: () => (performance.now() - launch) / 1000,
    ...(trackFrames ? { waitForFrame } : {}),
  }
}

export async function extractStills(videoPath, chapters, stillsDir, tools = null) {
  const { ffmpeg, ffprobe } = tools ?? await findVideoTools()
  const options = { env: childEnvironment(), timeout: 60_000 }
  const { stdout } = await run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=codec_name,width,height:format=duration,bit_rate", "-of", "json", videoPath], options)
  const { format, streams: [stream] } = JSON.parse(stdout)
  const duration = Number(format.duration)
  if (!Number.isFinite(duration) || stream.width !== WIDTH || stream.height !== HEIGHT || stream.codec_name !== "h264") {
    throw new SetupError("The encoded recording failed the format check.")
  }
  await mkdir(stillsDir, { recursive: true })
  for (const { id, seconds } of chapters) {
    if (!/^[a-z0-9-]+$/.test(id) || !Number.isFinite(seconds) || seconds < 0 || seconds >= duration) {
      throw new SetupError("A still timestamp fell outside the encoded recording.")
    }
    await run(ffmpeg, ["-v", "error", "-n", "-ss", seconds.toFixed(3), "-i", videoPath, "-frames:v", "1",
      "-c:v", "png", "-threads", "1", join(stillsDir, `${id}.png`)], options)
  }
  return { duration, width: stream.width, height: stream.height, codec: stream.codec_name, bitrate: Number(format.bit_rate) }
}
