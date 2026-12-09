import { createReadStream } from "node:fs"
import { mkdir, readFile, stat } from "node:fs/promises"
import { createServer } from "node:http"
import { dirname } from "node:path"
import { pipeline } from "node:stream/promises"
import { chromium } from "playwright"
import { buildEmbedHtml, escapeHtml } from "./embed-player.mjs"
import { escapeVtt, timestamp } from "./timeline-editor.mjs"

/** @import { Browser, Page } from "playwright" */
/** @import { CueEntry, EditTimeline, EmbedVerificationReport } from "../types.ts" */
/** @typedef {{ videoPath: string, posterPath: string, vttPath: string, transcriptPath: string,
 *   timeline: EditTimeline, disclosureLine?: string, desktopStillPath?: string,
 *   mobileStillPath?: string, sampleTimeSeconds?: number }} EmbedOptions */

const VIEWPORTS = {
  desktop: { width: 1280, height: 800, minimumVideoWidth: 680 },
  mobile: { width: 390, height: 844, minimumVideoWidth: 330 },
}

/** @param {string} header @param {number} size */
function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return undefined
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end) return { start, end }
}

/** @param {EmbedOptions} options */
async function startServer({ videoPath, posterPath, vttPath, transcriptPath, timeline, disclosureLine }) {
  const videoSize = (await stat(videoPath)).size
  const [poster, captions, transcript] = await Promise.all([readFile(posterPath), readFile(vttPath), readFile(transcriptPath, "utf8")])
  const transcriptHtml = transcript.trim().split(/\r?\n\s*\r?\n/).flatMap(paragraph => {
    if (paragraph.startsWith("# ") || paragraph.trim() === disclosureLine) return []
    const timing = /^\*\*([\d:.]+)\*\*\s+/.exec(paragraph)
    const text = timing ? paragraph.slice(timing[0].length) : paragraph
    return [`<p>${timing ? `<strong>${escapeHtml(timing[1])}</strong> ` : ""}${escapeHtml(text)}</p>`]
  }).join("\n")
  const html = buildEmbedHtml({
    title: timeline.title, videoUrl: "/video.mp4", posterUrl: "/poster.png",
    captionsUrl: "/captions.vtt", transcriptHtml, disclosureLine,
  })
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end()
        return
      }
      response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src 'self'; img-src 'self' data:")
      response.setHeader("X-Content-Type-Options", "nosniff")
      switch (request.url) {
        case "/video.mp4": {
          const header = request.headers.range
          const range = header ? byteRange(header, videoSize) : undefined
          response.setHeader("Accept-Ranges", "bytes")
          if (header && !range) {
            response.writeHead(416, { "Content-Range": "bytes */" + videoSize }).end()
            return
          }
          response.setHeader("Content-Type", "video/mp4")
          response.setHeader("Content-Length", range ? range.end - range.start + 1 : videoSize)
          if (range) response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${videoSize}`)
          response.writeHead(range ? 206 : 200)
          if (request.method === "HEAD") response.end()
          else await pipeline(createReadStream(videoPath, range), response)
          return
        }
        case "/":
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(request.method === "HEAD" ? undefined : html)
          return
        case "/poster.png":
          response.writeHead(200, { "Content-Type": "image/png" }).end(request.method === "HEAD" ? undefined : poster)
          return
        case "/captions.vtt":
          response.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" }).end(request.method === "HEAD" ? undefined : captions)
          return
        default:
          response.writeHead(404).end()
      }
    } catch {
      if (response.headersSent) response.destroy()
      else response.writeHead(500).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { resolve(undefined) })
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Loopback embed server has no TCP address.")
  }
  return {
    origin: "http://127.0.0.1:" + address.port,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve(undefined))
      server.closeAllConnections()
    }),
  }
}

/** @param {Page} page */
async function paint(page) {
  await page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(undefined) }) })
  }))
}

/** @param {Page} page @param {Buffer} on @param {Buffer} off */
async function changedPixels(page, on, off) {
  return page.evaluate(async images => {
    const pixels = await Promise.all(images.map(async png => {
      const img = new Image()
      img.src = "data:image/png;base64," + png
      await img.decode()
      const canvas = new OffscreenCanvas(img.width, img.height)
      const context = canvas.getContext("2d")
      if (!context) throw new Error("Cannot compare caption screenshots.")
      context.drawImage(img, 0, 0)
      return context.getImageData(0, 0, img.width, img.height)
    }))
    const [before, after] = pixels
    if (before.width !== after.width || before.height !== after.height) throw new Error("Caption toggle changed the video layout.")
    let changed = 0
    for (let i = 0; i < before.data.length; i += 4) {
      if (before.data[i] !== after.data[i] || before.data[i + 1] !== after.data[i + 1] || before.data[i + 2] !== after.data[i + 2]) changed++
    }
    return changed
  }, [on.toString("base64"), off.toString("base64")])
}

/** @param {CueEntry} cue @param {number} seconds */
function containsTime(cue, seconds) {
  const ms = seconds * 1000
  return ms >= Math.round(cue.startFrame * 1000 / 30) && ms < Math.round(cue.endFrame * 1000 / 30)
}

/** @param {EditTimeline} timeline */
export function defaultEmbedSample(timeline) {
  const firstCrop = timeline.segments.find(segment => segment.kind === "step" && segment.transform.crop
    && (segment.transform.crop.width < timeline.width || segment.transform.crop.height < timeline.height))
  const cue = timeline.cues.find(cue => cue.startFrame === firstCrop?.startFrame) ?? timeline.cues[0]
  if (!cue) throw new Error("Embed verification requires a UI step cue.")
  return (cue.startFrame + cue.endFrame) / (2 * timeline.fps)
}

/**
 * @param {Browser} browser @param {string} origin @param {keyof typeof VIEWPORTS} name
 * @param {EmbedOptions} options @param {number} seconds @param {CueEntry} expected
 */
async function verifyViewport(browser, origin, name, options, seconds, expected) {
  const { minimumVideoWidth, ...viewport } = VIEWPORTS[name]
  const context = await browser.newContext({ viewport, serviceWorkers: "block", deviceScaleFactor: 1 })
  try {
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    await context.routeWebSocket("**/*", route => route.close())
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    await page.goto(origin)
    const player = page.locator("#walkthrough-video")
    const toggle = page.locator("#caption-toggle")
    const transcript = page.getByRole("region", { name: "Transcript" })
    await page.waitForFunction(() => {
      const video = document.querySelector("video")
      if (video?.error) throw new Error("Walkthrough MP4 failed to load.")
      return video && video.readyState >= 2 && video.textTracks[0]?.cues
    })
    const metrics = await player.evaluate(async video => {
      if (!(video instanceof HTMLVideoElement)) throw new Error("Missing walkthrough video.")
      const poster = new Image()
      poster.src = video.poster
      await poster.decode()
      const { width, height } = video.getBoundingClientRect()
      return {
        posterLoaded: poster.naturalWidth > 0 && poster.naturalHeight > 0,
        width, height, videoWidth: video.videoWidth, videoHeight: video.videoHeight,
        duration: video.duration, cueCount: video.textTracks[0].cues?.length,
        noOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      }
    })
    if (!metrics.posterLoaded || !metrics.noOverflow || metrics.videoWidth !== options.timeline.width
        || metrics.videoHeight !== options.timeline.height || !(metrics.duration > 0)
        || Math.abs(metrics.width / metrics.height / (16 / 9) - 1) > 0.03 || metrics.width < minimumVideoWidth) {
      throw new Error("Poster, video dimensions, duration, or responsive layout failed.")
    }
    if (metrics.cueCount !== options.timeline.cues.length) throw new Error("Browser WebVTT cue count does not match the timeline.")
    const [videoBox, toggleBox, transcriptBox] = await Promise.all([player.boundingBox(), toggle.boundingBox(), transcript.boundingBox()])
    if (!videoBox || !toggleBox || !transcriptBox || toggleBox.height < 36 || toggleBox.x < videoBox.x
        || toggleBox.x + toggleBox.width > videoBox.x + videoBox.width || toggleBox.y < videoBox.y + videoBox.height
        || transcriptBox.y < toggleBox.y + toggleBox.height || !await toggle.evaluate(button =>
          button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight)
        || !await transcript.evaluate(region => region.scrollWidth <= region.clientWidth)
        || !(await transcript.innerText()).includes(expected.text)
        || (options.disclosureLine && !(await transcript.innerText()).includes(options.disclosureLine))) {
      throw new Error("Caption toggle or disclosure transcript is clipped, overlapping, or missing.")
    }

    await player.evaluate((video, time) => {
      if (!(video instanceof HTMLVideoElement)) throw new Error("Missing walkthrough video.")
      video.pause()
      if (video.currentTime === time && !video.seeking) return
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          video.removeEventListener("seeked", onSeek)
          reject(new Error("Timed out seeking the walkthrough video."))
        }, 5000)
        function onSeek() {
          clearTimeout(timeout)
          resolve(undefined)
        }
        video.addEventListener("seeked", onSeek, { once: true })
        video.currentTime = time
      })
    }, seconds)
    // Wait for the seek to complete and the requested frame to become paintable.
    await page.waitForFunction(time => {
      const video = document.querySelector("video")
      return video && !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - time) < 0.005
    }, seconds)
    await paint(page)
    const checkCaptionsOn = async () => {
      await page.waitForFunction(({ start, end, text }) => {
        const track = document.querySelector("video")?.textTracks[0]
        return track?.mode === "showing" && Array.from(track.activeCues ?? []).some(cue =>
          cue instanceof VTTCue && cue.startTime === start && cue.endTime === end && cue.text === text)
      }, {
        start: Number((expected.startFrame / 30).toFixed(3)),
        end: Number((expected.endFrame / 30).toFixed(3)),
        text: escapeVtt(expected.text),
      })
      if (await toggle.getAttribute("aria-pressed") !== "true") throw new Error("Caption toggle is not pressed while captions are showing.")
      return player.evaluate(video => video instanceof HTMLVideoElement ? video.textTracks[0].activeCues?.length ?? 0 : 0)
    }
    const activeCueCount = await checkCaptionsOn()
    const stillPath = name === "desktop" ? options.desktopStillPath : options.mobileStillPath
    if (stillPath) await mkdir(dirname(stillPath), { recursive: true })
    const still = await page.locator("#walkthrough-embed").screenshot({ path: stillPath })
    const on = await player.screenshot()
    await toggle.click()
    if (await toggle.getAttribute("aria-pressed") !== "false"
        || await player.evaluate(video => video instanceof HTMLVideoElement && video.textTracks[0].mode) !== "hidden") {
      throw new Error("Caption toggle failed to hide the native text track.")
    }
    await paint(page)
    const changedVideoPixels = await changedPixels(page, on, await player.screenshot())
    if (changedVideoPixels === 0) throw new Error("Rendered video pixels are identical with captions on and off.")
    await toggle.click()
    await checkCaptionsOn()
    return {
      width: metrics.width, height: metrics.height, duration: metrics.duration,
      cueCount: metrics.cueCount, activeCueCount, changedVideoPixels,
      stillWidth: still.readUInt32BE(16), stillHeight: still.readUInt32BE(20),
    }
  } finally {
    await context.close()
  }
}

/** @param {EmbedOptions} options @returns {Promise<EmbedVerificationReport>} */
export async function verifyDocsEmbed(options) {
  /** @type {EmbedVerificationReport} */
  const report = { ok: false, errors: [], warnings: [], metrics: { desktop: null, mobile: null } }
  /** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
  let server
  /** @type {Browser | undefined} */
  let browser
  try {
    const seconds = options.sampleTimeSeconds ?? defaultEmbedSample(options.timeline)
    const expected = options.timeline.cues.find(cue => containsTime(cue, seconds))
    if (!expected) throw new Error("No WebVTT cue at the requested sample time.")
    server = await startServer(options)
    browser = await chromium.launch({
      headless: true,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--no-proxy-server"],
    })
    for (const viewport of /** @type {const} */ (["desktop", "mobile"])) {
      try {
        report.metrics[viewport] = await verifyViewport(browser, server.origin, viewport, options, seconds, expected)
      } catch (error) {
        report.errors.push(`${viewport} embed at ${timestamp(Math.round(seconds * 30))}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error))
  } finally {
    const cleanup = await Promise.allSettled([browser?.close(), server?.close()])
    for (const result of cleanup) {
      if (result.status === "rejected") report.errors.push("Embed cleanup failed.")
    }
  }
  report.ok = report.errors.length === 0
  return report
}
