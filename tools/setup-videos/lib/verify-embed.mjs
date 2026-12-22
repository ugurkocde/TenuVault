import { createReadStream } from "node:fs"
import { mkdir, readFile, stat } from "node:fs/promises"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { pipeline } from "node:stream/promises"
import { chromium } from "playwright"
import { buildEmbedHtml, formatTranscriptHtml } from "./embed-player.mjs"
import { escapeVtt, timestamp } from "./timeline-editor.mjs"

/** @import { Browser, Page } from "playwright" */
/** @import { CueEntry, EditTimeline, EmbedVerificationReport } from "../types.ts" */
/** @typedef {{ videoPath: string, posterPath: string, vttPath: string, transcriptPath: string,
 *   timeline: EditTimeline, disclosureLine?: string, disclosureBadge?: string,
 *   desktopStillPath?: string, mobileStillPath?: string, desktopCuesDir?: string,
 *   mobileCuesDir?: string, sampleTimeSeconds?: number }} EmbedOptions */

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
async function startServer({ videoPath, posterPath, vttPath, transcriptPath, timeline, disclosureLine, disclosureBadge }) {
  const videoSize = (await stat(videoPath)).size
  const [poster, captions, transcript] = await Promise.all([readFile(posterPath), readFile(vttPath), readFile(transcriptPath, "utf8")])
  const html = buildEmbedHtml({
    title: timeline.title, videoUrl: "/video.mp4", posterUrl: "/poster.png",
    captionsUrl: "/captions.vtt", transcriptHtml: formatTranscriptHtml(transcript, disclosureLine),
    aspectRatio: timeline.aspectRatio, disclosureLine, disclosureBadge,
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
    if (before.width !== after.width || before.height !== after.height) throw new Error("Caption toggle changed the caption bar dimensions.")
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

/** @param {Page} page @param {number} seconds */
async function seek(page, seconds) {
  await page.getByRole("slider", { name: "Seek video" }).fill(String(Math.round(seconds * 100) / 100))
  await page.waitForFunction(time => {
    const video = document.querySelector("video")
    return video && !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - time) < 0.02
  }, seconds)
  await paint(page)
}

/**
 * The docs header, menu button and mobile table of contents are fixed. After the jump link the
 * video and controls must land below them. After seeking or fullscreen only the controls must
 * stay clear, since the top of a tall video may scroll under the fixed header like any content.
 * @param {import("playwright").Locator} embed @param {{ controlsOnly?: boolean }} [options]
 */
export async function assertWalkthroughHeaderClear(embed, { controlsOnly = false } = {}) {
  const overlap = await embed.evaluate((element, selector) => {
    const chrome = [...(element.closest(".page")?.querySelectorAll(".page > .header, mobile-starlight-toc > nav, .sl-menu-button") ?? [])]
    return [...element.querySelectorAll(selector)].some(target => {
      const box = target.getBoundingClientRect()
      return chrome.some(header => {
        const head = header.getBoundingClientRect()
        return head.width > 0 && head.height > 0 && head.right > 0 && head.left < innerWidth
          && Math.max(head.top, box.top, 0) < Math.min(head.bottom, box.bottom, innerHeight)
          && Math.max(head.left, box.left, 0) < Math.min(head.right, box.right, innerWidth)
      })
    })
  }, controlsOnly ? ".tv-walkthrough-controls" : "video, .tv-walkthrough-controls")
  if (overlap) throw new Error(controlsOnly ? "The docs header overlaps the playback controls." : "The docs header overlaps the video or playback controls.")
}

/** @param {Page} page @param {string | undefined} stillPath */
async function checkFullscreen(page, stillPath) {
  const player = page.locator(".tv-walkthrough-player")
  const button = page.getByRole("button", { name: "Fullscreen", exact: true })
  await button.click()
  await page.waitForFunction(() => document.fullscreenElement?.classList.contains("tv-walkthrough-player"))
  await page.getByRole("slider", { name: "Seek video" }).waitFor({ state: "visible" })
  await checkCaptionLayout(page)
  if (stillPath) await page.screenshot({ path: stillPath.replace(/\.png$/i, "") + "-fullscreen.png" })
  await page.getByRole("button", { name: "Exit fullscreen", exact: true }).click()
  await page.waitForFunction(() => document.fullscreenElement === null)
  await button.waitFor({ state: "visible" })
  if (!await player.isVisible()) throw new Error("Player was hidden after exiting fullscreen.")
}

/** @param {Page} page @param {CueEntry} cue */
async function checkCaptionsOn(page, cue) {
  await page.waitForFunction(({ start, end, raw, text }) => {
    const track = document.querySelector("video")?.textTracks[0]
    const bar = document.querySelector("#walkthrough-caption-bar")
    return track?.mode === "hidden" && Array.from(track.activeCues ?? []).some(cue =>
      cue instanceof VTTCue && cue.startTime === start && cue.endTime === end && cue.text === raw)
      && bar instanceof HTMLElement && bar.innerText.trim().includes(text)
  }, {
    start: Number((cue.startFrame / 30).toFixed(3)),
    end: Number((cue.endFrame / 30).toFixed(3)),
    raw: escapeVtt(cue.text),
    text: cue.text,
  })
  const bar = page.locator("#walkthrough-caption-bar")
  const toggle = page.locator("#caption-toggle")
  await checkCaptionLayout(page)
  if (await toggle.getAttribute("aria-pressed") !== "true" || await toggle.innerText() !== "Captions: On"
      || await bar.getAttribute("data-captions-active") !== "true") {
    throw new Error("Caption controls do not report the active caption state.")
  }
  return page.$eval("video", video => video.textTracks[0].activeCues?.length ?? 0)
}

/** @param {Page} page */
async function checkCaptionLayout(page) {
  const bar = page.locator("#walkthrough-caption-bar")
  const [barBox, videoBox] = await Promise.all([bar.boundingBox(), page.locator("video").boundingBox()])
  if (!barBox || !videoBox || !await bar.isVisible()
      || barBox.y < videoBox.y + videoBox.height - 1
      || !await bar.evaluate(element => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)
      || !await bar.locator("span").evaluate(text => text.scrollWidth <= text.clientWidth && text.scrollHeight <= text.clientHeight)) {
    throw new Error("Caption bar is hidden, clipped, or overlapping the video.")
  }
}

/** @param {Page} page @param {EmbedOptions} options */
async function checkLayout(page, options) {
  await checkCaptionLayout(page)
  const disclosure = page.locator("#walkthrough-disclosure")
  if (options.disclosureLine || options.disclosureBadge || await disclosure.count()) {
    const [disclosureBox, videoBox] = await Promise.all([disclosure.boundingBox(), page.locator("video").boundingBox()])
    if (!disclosureBox || !videoBox || !await disclosure.isVisible() || disclosureBox.y + disclosureBox.height > videoBox.y + 1
        || !await disclosure.evaluate(element => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight
          && parseFloat(getComputedStyle(element).fontSize) >= 12)) {
      throw new Error("Disclosure banner is missing, clipped, too small, or overlapping the video.")
    }
  }

  const layoutError = await page.evaluate(() => {
    const embed = document.querySelector("#walkthrough-embed")
    const bar = document.querySelector("#walkthrough-caption-bar")
    const controls = document.querySelector(".tv-walkthrough-controls")
    const buttons = [...(controls?.querySelectorAll("button") ?? [])]
    const seek = document.querySelector("#walkthrough-seek")
    const transcript = document.querySelector("#walkthrough-transcript")
    if (!embed || !bar || !controls || buttons.length !== 3 || !seek || !transcript) return "Incomplete walkthrough markup."
    const column = embed.getBoundingClientRect()
    const barBox = bar.getBoundingClientRect()
    const controlsBox = controls.getBoundingClientRect()
    const seekBox = seek.getBoundingClientRect()
    const transcriptBox = transcript.getBoundingClientRect()
    if (controlsBox.top < barBox.bottom || seekBox.left < column.left || seekBox.right > column.right || buttons.some((button, index) => {
      const box = button.getBoundingClientRect()
      return box.height < 36 || box.left < column.left || box.right > column.right
        || box.top < barBox.bottom || box.bottom > controlsBox.bottom
        || button.scrollWidth > button.clientWidth || button.scrollHeight > button.clientHeight
        || buttons.slice(index + 1).some(other => {
          const next = other.getBoundingClientRect()
          return box.left < next.right && box.right > next.left && box.top < next.bottom && box.bottom > next.top
        })
    })) return "Playback or caption controls are clipped or overlapping."
    if (transcriptBox.top < controlsBox.bottom || transcriptBox.width === 0 || transcriptBox.height === 0
        || transcript.scrollWidth > transcript.clientWidth || transcript.scrollHeight > transcript.clientHeight) {
      return "Transcript is missing, clipped, or overlapping the controls."
    }
  })
  if (layoutError) throw new Error(layoutError)

  const transcript = await page.getByRole("region", { name: "Transcript" }).innerText()
  const missingCue = options.timeline.cues.find(cue => !transcript.includes(cue.text))
  if (missingCue) throw new Error(`Transcript is missing the ${missingCue.stepId} cue text.`)
  if (options.disclosureLine && !transcript.includes(options.disclosureLine)) throw new Error("Transcript is missing the disclosure.")
}

/** @param {Page} page @param {number} duration */
async function checkPlayback(page, duration) {
  const playback = page.locator("#playback-toggle")
  if (!await page.$eval("video", video => video.paused) || await playback.getAttribute("aria-pressed") !== "false"
      || await playback.innerText() !== "Play video") {
    throw new Error("Walkthrough should start paused.")
  }
  const start = await page.$eval("video", video => video.currentTime)
  await playback.click()
  await page.waitForFunction(() => {
    const video = document.querySelector("video")
    const button = document.querySelector("#playback-toggle")
    return video && !video.paused && button?.textContent === "Pause video" && button.getAttribute("aria-pressed") === "true"
  })
  const advance = Math.min(0.15, duration / 3)
  await page.waitForFunction(time => (document.querySelector("video")?.currentTime ?? 0) >= time, start + advance)
  await playback.click()
  await page.waitForFunction(() => {
    const video = document.querySelector("video")
    const button = document.querySelector("#playback-toggle")
    return video?.paused && button?.textContent === "Play video" && button.getAttribute("aria-pressed") === "false"
  })
  return await page.$eval("video", video => video.currentTime) - start
}

/** @param {Page} page */
async function stageGeometry(page) {
  return page.locator("#walkthrough-stage").evaluate(stage => Array.from(stage.children, element => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return [x + window.scrollX, y + window.scrollY, width, height]
  }))
}

/**
 * @param {Browser} browser @param {string} origin @param {keyof typeof VIEWPORTS} name
 * @param {EmbedOptions} options @param {number} seconds @param {CueEntry} expected
 */
async function verifyViewport(browser, origin, name, options, seconds, expected) {
  const { minimumVideoWidth, ...viewport } = VIEWPORTS[name]
  const portraitDesktop = name === "desktop" && options.timeline.aspectRatio === "9:16"
  const context = await browser.newContext({ viewport, serviceWorkers: "block", deviceScaleFactor: 1 })
  try {
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    await context.routeWebSocket("**/*", route => route.close())
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    await page.goto(origin)
    const player = page.locator("#walkthrough-video")
    const toggle = page.locator("#caption-toggle")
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
        || metrics.videoHeight !== options.timeline.height || !Number.isFinite(metrics.duration) || metrics.duration <= 0
        || Math.abs(metrics.width / metrics.height / (options.timeline.width / options.timeline.height) - 1) > 0.03
        || metrics.width < (portraitDesktop ? VIEWPORTS.mobile.minimumVideoWidth : minimumVideoWidth)
        || (portraitDesktop && metrics.height >= viewport.height)) {
      throw new Error("Poster, video dimensions, duration, or responsive layout failed.")
    }
    if (metrics.cueCount !== options.timeline.cues.length) throw new Error("Browser WebVTT cue count does not match the timeline.")
    await checkLayout(page, options)
    const playbackAdvancedSeconds = await checkPlayback(page, metrics.duration)
    const embed = page.locator("#walkthrough-embed")
    await page.getByRole("link", { name: "Jump to walkthrough" }).click()
    await paint(page)
    await assertWalkthroughHeaderClear(embed)
    const slider = page.getByRole("slider", { name: "Seek video" })
    await slider.press("End")
    await page.waitForFunction(() => {
      const video = document.querySelector("video")
      return video && !video.seeking && video.currentTime >= video.duration - 0.02
    })
    await assertWalkthroughHeaderClear(embed, { controlsOnly: true })
    const captionBar = page.locator("#walkthrough-caption-bar")
    const cuesDir = name === "desktop" ? options.desktopCuesDir : options.mobileCuesDir
    const cueStillPaths = []
    const cuePixelChanges = []
    if (cuesDir) await mkdir(cuesDir, { recursive: true })
    for (const [index, cue] of options.timeline.cues.entries()) {
      try {
        await seek(page, (cue.startFrame + cue.endFrame) / (2 * options.timeline.fps))
        await assertWalkthroughHeaderClear(embed, { controlsOnly: true })
        await checkCaptionsOn(page, cue)
        if (cuesDir) {
          if (/[\\/]/.test(cue.stepId)) throw new Error("Cue step ID cannot contain a path separator.")
          const path = join(cuesDir, `cue-${String(index + 1).padStart(2, "0")}-${cue.stepId}.png`)
          await embed.screenshot({ path })
          cueStillPaths.push(path)
        }
        const on = await captionBar.screenshot()
        const geometry = await stageGeometry(page)
        await toggle.click()
        await paint(page)
        if (await toggle.getAttribute("aria-pressed") !== "false" || await toggle.innerText() !== "Captions: Off"
            || await captionBar.getAttribute("data-captions-active") !== "false" || (await captionBar.innerText()).trim()
            || await page.$eval("video", video => video.textTracks[0].mode) !== "hidden") {
          throw new Error("Caption toggle failed to hide the rendered caption.")
        }
        const changed = await changedPixels(page, on, await captionBar.screenshot())
        if (changed <= 50) throw new Error("Caption toggle changed too few rendered caption pixels.")
        if (JSON.stringify(await stageGeometry(page)) !== JSON.stringify(geometry)) {
          throw new Error("Caption toggle shifted the video or caption bar.")
        }
        await toggle.click()
        await checkCaptionsOn(page, cue)
        cuePixelChanges.push(changed)
      } catch (error) {
        throw new Error(`Cue ${index + 1} (${cue.stepId}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    await seek(page, seconds)
    const activeCueCount = await checkCaptionsOn(page, expected)
    const stillPath = name === "desktop" ? options.desktopStillPath : options.mobileStillPath
    if (stillPath) await mkdir(dirname(stillPath), { recursive: true })
    const still = await embed.screenshot({ path: stillPath })
    await assertWalkthroughHeaderClear(embed, { controlsOnly: true })
    await checkFullscreen(page, stillPath)
    await assertWalkthroughHeaderClear(embed, { controlsOnly: true })
    return {
      width: metrics.width, height: metrics.height, duration: metrics.duration,
      cueCount: metrics.cueCount, activeCueCount, verifiedCueCount: cuePixelChanges.length, playbackVerified: true,
      playbackAdvancedSeconds, changedVideoPixels: Math.min(...cuePixelChanges), cueStillPaths,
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
