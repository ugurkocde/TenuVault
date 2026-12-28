import { afterEach, expect, it, vi } from "vitest"
import manifest from "../../docs-site/src/data/walkthroughs.json"
import { formatTranscriptHtml, renderWalkthroughEmbed, WALKTHROUGH_EMBED_SCRIPT, WALKTHROUGH_EMBED_STYLES } from "../../docs-site/src/lib/walkthrough-embed"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

const options = {
  title: "Check a backup",
  videoUrl: "video.mp4",
  posterUrl: "poster.png",
  captionsUrl: "captions.vtt",
  transcriptHtml: formatTranscriptHtml("# Check a backup\n\n**00:00:02.400** Open Backup & Restore."),
}

function player(source = options) {
  document.body.innerHTML = renderWalkthroughEmbed(source)
  const video = document.querySelector("video")!
  Object.defineProperty(video, "textTracks", { value: [new EventTarget()] })
  const surface = document.querySelector<HTMLButtonElement>(".tv-walkthrough-surface")!
  const playback = document.querySelector<HTMLButtonElement>("#playback-toggle")!
  const error = document.querySelector<HTMLElement>(".tv-walkthrough-error")!
  return { video, surface, playback, error }
}

function publishedPlayer() {
  vi.stubEnv("VERCEL", "1")
  const { videoUrl, posterUrl, captionsUrl } = manifest.walkthroughs.find(item => item.id === "FV-40")!
  const controls = player({ ...options, videoUrl, posterUrl, captionsUrl })
  const play = vi.spyOn(controls.video, "play").mockResolvedValue()
  return { ...controls, play, videoUrl, posterUrl, captionsUrl }
}

function slowRecovery() {
  vi.useFakeTimers()
  const { video, playback, play } = publishedPlayer()
  Object.defineProperty(video, "error", { get: () => video.src.startsWith("blob:") ? null : { code: 4 } })
  let download!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(controller) { download = controller } })
  vi.stubGlobal("fetch", async (_url: string, { signal }: RequestInit) => {
    signal!.addEventListener("abort", () => download.error(signal!.reason))
    return new Response(stream, { headers: { "content-type": "video/mp4", "content-length": "4" } })
  })
  const createObjectURL = vi.fn((_file: Blob) => "blob:walkthrough")
  vi.stubGlobal("URL", { createObjectURL })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  playback.click()
  const message = document.querySelector(".tv-walkthrough-loading")!
  return { download, playback, message, play, createObjectURL }
}

it("keeps the normal MP4 stream and serves the track, poster and recovery file from the docs site", () => {
  const { video, videoUrl, posterUrl, captionsUrl } = publishedPlayer()
  expect(video.src).toBe(videoUrl)
  expect(video.hasAttribute("crossorigin")).toBe(false)
  expect(video.dataset.fallback).toBe(new URL(videoUrl).pathname)
  expect(video.getAttribute("poster")).toBe(new URL(posterUrl).pathname)
  expect(video.querySelector("track")?.getAttribute("src")).toBe(new URL(captionsUrl).pathname)
  vi.stubEnv("VERCEL", undefined)
  const local = player({ ...options, videoUrl, posterUrl, captionsUrl }).video
  expect(local.crossOrigin).toBe("anonymous")
  expect(local.querySelector("track")?.src).toBe(captionsUrl)
  expect(local.dataset.fallback).toBeUndefined()
})

it("downloads the file on the first Play video click if both streams fail to preload, without downloading before the click", async () => {
  const { video, playback, surface, error, play } = publishedPlayer()
  const scroll = vi.fn()
  video.closest(".tv-walkthrough-player")!.scrollIntoView = scroll
  Object.defineProperty(video, "error", { get: () => video.src.startsWith("blob:") ? null : { code: 4 } })
  const file = new Response("movie", { headers: { "content-type": "video/mp4" } })
  const request = vi.fn().mockResolvedValue(file)
  vi.stubGlobal("fetch", request)
  vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:walkthrough") })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(request).not.toHaveBeenCalled()
  expect(playback.getAttribute("aria-label")).toBe("Play video")
  playback.click()
  expect(scroll).toHaveBeenCalledWith({ block: "nearest", behavior: "instant" })
  expect(playback.getAttribute("aria-label")).toBe("Loading video")
  expect(playback.getAttribute("aria-disabled")).toBe("true")
  expect(surface.disabled).toBe(true)
  playback.click()
  video.dispatchEvent(new Event("error"))
  await vi.waitFor(() => expect(play).toHaveBeenCalledOnce())
  expect(request).toHaveBeenCalledExactlyOnceWith(video.dataset.fallback, expect.anything())
  expect(video.src).toBe("blob:walkthrough")
  expect(error.hidden).toBe(true)
  expect(playback.getAttribute("aria-disabled")).toBe("false")
})

it("shows recovery progress and finishes a transfer that takes more than 30 seconds", async () => {
  const { download, playback, message, play, createObjectURL } = slowRecovery()
  await vi.advanceTimersByTimeAsync(20000)
  download.enqueue(new Uint8Array([1, 2]))
  await vi.advanceTimersByTimeAsync(20000)
  expect(playback.getAttribute("aria-label")).toBe("Loading video")
  expect(message.textContent).toBe("Loading video… 50%")
  download.enqueue(new Uint8Array([3, 4]))
  download.close()
  await vi.advanceTimersByTimeAsync(0)
  expect(createObjectURL.mock.calls[0]?.[0]).toMatchObject({ size: 4, type: "video/mp4" })
  expect(play).toHaveBeenCalledOnce()
  expect(message.textContent).toBe("Loading video…")
})

it("offers retry after 30 seconds without more bytes and never plays the partial file", async () => {
  const { download, playback, message, play, createObjectURL } = slowRecovery()
  download.enqueue(new Uint8Array([1]))
  await vi.advanceTimersByTimeAsync(30001)
  expect(playback.getAttribute("aria-label")).toBe("Retry video")
  expect(message.textContent).toBe("Loading video…")
  expect(createObjectURL).not.toHaveBeenCalled()
  expect(play).not.toHaveBeenCalled()
})

it("keeps the selected transcript time and keyboard focus while loading the recovery file", async () => {
  const { video, playback, play } = publishedPlayer()
  Object.defineProperty(video, "error", { get: () => video.src.startsWith("blob:") ? null : { code: 4 } })
  const file = new Response("movie", { headers: { "content-type": "video/mp4" } })
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(file))
  vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:walkthrough") })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  document.querySelector<HTMLButtonElement>(".tv-walkthrough-transcript button")!.click()
  expect(playback.getAttribute("aria-label")).toBe("Loading video")
  expect(document.activeElement).toBe(playback)
  await vi.waitFor(() => expect(play).toHaveBeenCalledOnce())
  expect(video.src).toBe("blob:walkthrough")
  expect(video.currentTime).toBe(2.4)
  expect(document.activeElement).toBe(playback)
})

it("keeps retry and the original link available if the stream and docs route both fail", async () => {
  const { video, playback, surface, error, play, videoUrl } = publishedPlayer()
  play
    .mockRejectedValueOnce(new DOMException("Stream failed", "NotSupportedError"))
    .mockRejectedValueOnce(new DOMException("Docs stream failed", "NotSupportedError"))
  Object.defineProperty(video, "error", { get: () => video.src === videoUrl ? null : { code: 4 } })
  const request = vi.fn().mockResolvedValue(new Response("<html>Unavailable</html>"))
  vi.stubGlobal("fetch", request)
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  surface.click()
  await vi.waitFor(() => expect(error.hidden).toBe(false))
  expect(request).toHaveBeenCalledOnce()
  expect(playback.getAttribute("aria-label")).toBe("Retry video")
  expect(error.querySelector("a")?.href).toBe(videoUrl)
  playback.click()
  expect(play).toHaveBeenCalledTimes(3)
  expect(error.hidden).toBe(true)
  expect(video.src).toBe(videoUrl)
})

it("streams from the docs site when the direct stream fails, without downloading the whole file", async () => {
  const { video, playback, error, play, videoUrl } = publishedPlayer()
  Object.defineProperty(video, "error", { get: () => video.src === videoUrl ? { code: 4 } : null })
  const request = vi.fn()
  vi.stubGlobal("fetch", request)
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(new URL(video.src).pathname).toBe(new URL(videoUrl).pathname)
  expect(video.src).not.toBe(videoUrl)
  expect(play).not.toHaveBeenCalled()
  // The error queued for the direct stream can arrive after the source changed.
  video.dispatchEvent(new Event("error"))
  playback.click()
  await Promise.resolve()
  expect(play).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
  expect(error.hidden).toBe(true)
})

it("offers Play again if the browser needs another tap", async () => {
  const { playback, error, play } = publishedPlayer()
  play.mockRejectedValueOnce(new DOMException("Tap required", "NotAllowedError"))
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  playback.click()
  await Promise.resolve()
  await Promise.resolve()
  expect(error.hidden).toBe(true)
  expect(playback.getAttribute("aria-label")).toBe("Play video")
})

it("keeps native controls until the custom player can handle playback", () => {
  document.body.innerHTML = renderWalkthroughEmbed(options)
  const video = document.querySelector("video")!
  expect(video.controls).toBe(true)
  Object.defineProperty(video, "textTracks", { value: [] })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(video.controls).toBe(true)
  expect(document.querySelector("[data-walkthrough-ready]")).toBeNull()
  expect(document.querySelector(".tv-walkthrough-transcript button")).toBeNull()
  expect(document.querySelector(".tv-walkthrough-transcript strong")?.textContent).toBe("00:00:02.400")
})

it("updates the time, scrubber and speed without losing the selected rate on a reload", () => {
  const { video } = player()
  Object.defineProperty(video, "duration", { value: 80 })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  const seek = document.querySelector<HTMLInputElement>("#walkthrough-seek")!
  const speed = document.querySelector<HTMLSelectElement>('select[aria-label="Playback speed"]')!
  expect(speed.value).toBe("1")
  speed.value = "1.25"
  speed.dispatchEvent(new Event("change"))
  expect(video.playbackRate).toBe(1.25)
  expect(video.defaultPlaybackRate).toBe(1.25)
  seek.value = "20"
  seek.dispatchEvent(new Event("input"))
  expect(video.currentTime).toBe(20)
  expect(seek.style.getPropertyValue("--progress")).toBe("25%")
  expect(seek.getAttribute("aria-valuetext")).toBe("0:20 of 1:20")
  expect(document.querySelector("#walkthrough-time")?.textContent).toBe("0:20 / 1:20")
  seek.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }))
  expect(video.currentTime).toBe(21)
  expect(seek.getAttribute("aria-valuetext")).toBe("0:21 of 1:20")
  seek.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }))
  expect(video.currentTime).toBe(20)
})

it("plays a transcript step at its exact cue and keeps an already playing video running", () => {
  const { video, playback } = player()
  const play = vi.spyOn(video, "play").mockResolvedValue()
  const pause = vi.spyOn(video, "pause").mockImplementation(() => {})
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  const step = document.querySelector<HTMLButtonElement>(".tv-walkthrough-transcript button")!
  expect(step.textContent).toBe("0:02 Open Backup & Restore.")
  step.click()
  expect(video.currentTime).toBe(2.4)
  expect(play).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(playback)
  vi.spyOn(video, "paused", "get").mockReturnValue(false)
  video.currentTime = 10
  step.click()
  expect(video.currentTime).toBe(2.4)
  expect(pause).not.toHaveBeenCalled()
  expect(play).toHaveBeenCalledOnce()
})

it("shows only the new instruction if both cues are active at a transcript boundary", () => {
  const { video } = player()
  const track = Object.assign(video.textTracks[0]!, {
    activeCues: [
      { startTime: 0, endTime: 2.4, text: "Previous step." },
      { startTime: 2.4, endTime: 5, text: "Open Backup & Restore." },
    ],
  })
  video.currentTime = 2.4
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  const caption = document.querySelector(".tv-walkthrough-caption-bar span")!
  expect(caption.textContent).toBe("Open Backup & Restore.")
  Object.assign(track, { activeCues: [] })
  track.dispatchEvent(new Event("cuechange"))
  expect(caption.textContent).toBe("")
})

it("plays from the poster and keeps both playback controls in sync", () => {
  const { video, surface, playback } = player()
  const play = vi.spyOn(video, "play").mockResolvedValue()
  const pause = vi.spyOn(video, "pause").mockImplementation(() => {})
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(video.controls).toBe(false)
  surface.click()
  expect(play).toHaveBeenCalledOnce()
  vi.spyOn(video, "paused", "get").mockReturnValue(false)
  video.dispatchEvent(new Event("play"))
  expect(surface.getAttribute("aria-label")).toBe("Pause walkthrough")
  expect(playback.getAttribute("aria-label")).toBe("Pause video")
  expect(playback.dataset.action).toBe("Pause")
  expect(playback.querySelector('[data-icon="pause"]')).not.toBeNull()
  const bar = document.querySelector(".tv-walkthrough-caption-bar")!
  video.dispatchEvent(new Event("waiting"))
  expect(bar.getAttribute("aria-busy")).toBe("true")
  Object.defineProperty(video, "readyState", { value: HTMLMediaElement.HAVE_FUTURE_DATA })
  video.dispatchEvent(new Event("playing"))
  expect(bar.getAttribute("aria-busy")).toBe("false")
  playback.click()
  expect(pause).toHaveBeenCalledOnce()
  vi.spyOn(video, "ended", "get").mockReturnValue(true)
  video.dispatchEvent(new Event("ended"))
  expect(surface.hasAttribute("data-playing")).toBe(false)
  expect(playback.getAttribute("aria-label")).toBe("Play video")
  expect(playback.dataset.action).toBe("Play")
})

it("offers the direct MP4 and reloads a failed video on retry", () => {
  const { video, surface, playback, error } = player()
  const play = vi.spyOn(video, "play").mockResolvedValue()
  const load = vi.spyOn(video, "load").mockImplementation(() => {})
  Object.defineProperty(video, "error", { value: { code: 2 } })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(error.hidden).toBe(false)
  expect(error.querySelector("a")?.href).toBe(video.src)
  expect(playback.getAttribute("aria-label")).toBe("Retry video")
  surface.click()
  expect(load).toHaveBeenCalledOnce()
  expect(play).toHaveBeenCalledOnce()
  expect(error.hidden).toBe(true)
  video.dispatchEvent(new Event("error"))
  expect(error.hidden).toBe(false)
})

it("reports playback rejection but ignores a play interrupted by pause", async () => {
  const { video, surface, error } = player()
  vi.spyOn(video, "play")
    .mockRejectedValueOnce(new DOMException("Paused", "AbortError"))
    .mockRejectedValueOnce(new DOMException("Unavailable", "NotSupportedError"))
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  surface.click()
  await Promise.resolve()
  expect(error.hidden).toBe(true)
  surface.click()
  await Promise.resolve()
  expect(error.hidden).toBe(false)
})

it("keeps the caption grid in the layout from the poster through the first Play click", () => {
  const { video, playback } = player()
  vi.spyOn(video, "play").mockResolvedValue()
  const style = document.createElement("style")
  style.textContent = WALKTHROUGH_EMBED_STYLES
  document.body.append(style)
  const bar = document.querySelector(".tv-walkthrough-caption-bar")!
  expect(getComputedStyle(bar).display).toBe("none")
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(getComputedStyle(bar).display).toBe("grid")
  expect(getComputedStyle(bar).visibility).toBe("hidden")
  expect(bar.querySelector("[data-cue]")?.getAttribute("data-cue")).toBe("Open Backup & Restore.")
  playback.click()
  expect(getComputedStyle(bar).display).toBe("grid")
  expect(getComputedStyle(bar).visibility).toBe("visible")
})

it("sizes each player from its transcript before a late track loads and avoids duplicate sizing cues", () => {
  document.body.innerHTML = renderWalkthroughEmbed(options) + renderWalkthroughEmbed(options)
  const players = Array.from(document.querySelectorAll("article"))
  const tracks = players.map((player, index) => {
    const track = Object.assign(new EventTarget(), {
      mode: "disabled",
      cues: [{ text: "Open Backup & Restore." }, { text: "Review the types that could not be read." }],
      activeCues: [{ text: "Open Backup & Restore." }],
    })
    Object.defineProperty(player.querySelector("video")!, "textTracks", { value: [track] })
    Object.defineProperty(player.querySelector("track")!, "readyState", { value: index ? HTMLTrackElement.LOADING : HTMLTrackElement.LOADED })
    return track
  })

  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(players[1]!.querySelectorAll("[data-cue]")).toHaveLength(1)
  expect(players[1]!.querySelector("[data-cue]")?.getAttribute("data-cue")).toBe("Open Backup & Restore.")
  players[1]!.querySelector("track")!.dispatchEvent(new Event("load"))
  for (const player of players) {
    expect(Array.from(player.querySelectorAll<HTMLElement>("[data-cue]"), cue => cue.dataset.cue)).toEqual(tracks[0]!.cues.map(cue => cue.text))
    expect(player.querySelector(".tv-walkthrough-transcript p")?.textContent).toContain("Open Backup & Restore.")
  }
  const bar = players[1]!.querySelector(".tv-walkthrough-caption-bar")!
  players[1]!.querySelector<HTMLButtonElement>('[id^="caption-toggle"]')!.click()
  expect(bar.getAttribute("data-captions-active")).toBe("false")
  expect(players[0]!.querySelector(".tv-walkthrough-caption-bar")?.getAttribute("data-captions-active")).toBe("true")
  tracks[1]!.activeCues = [tracks[1]!.cues[1]!]
  tracks[1]!.dispatchEvent(new Event("cuechange"))
  players[1]!.querySelector<HTMLButtonElement>('[id^="caption-toggle"]')!.click()
  expect(bar.getAttribute("data-captions-active")).toBe("true")
  expect(bar.querySelector("span")?.textContent).toBe("Review the types that could not be read.")
  expect(bar.querySelectorAll("[data-cue]")).toHaveLength(2)
})
