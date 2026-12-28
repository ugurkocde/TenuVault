import { afterEach, expect, it, vi } from "vitest"
import manifest from "../../docs-site/src/data/walkthroughs.json"
import { formatTranscriptHtml, renderWalkthroughEmbed, WALKTHROUGH_EMBED_SCRIPT } from "../../docs-site/src/lib/walkthrough-embed"

afterEach(() => {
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

it("recovers a failed preload on the first Play video click without downloading before the click", async () => {
  const { video, playback, surface, error, play, videoUrl } = publishedPlayer()
  const scroll = vi.fn()
  video.closest(".tv-walkthrough-player")!.scrollIntoView = scroll
  Object.defineProperty(video, "error", { get: () => video.src === videoUrl ? { code: 4 } : null })
  const file = new Response("movie", { headers: { "content-type": "video/mp4" } })
  const request = vi.fn().mockResolvedValue(file)
  vi.stubGlobal("fetch", request)
  vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:walkthrough") })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(request).not.toHaveBeenCalled()
  expect(playback.textContent).toBe("Play video")
  playback.click()
  expect(scroll).toHaveBeenCalledWith({ block: "nearest", behavior: "instant" })
  expect(playback.textContent).toBe("Loading video")
  expect(surface.disabled).toBe(true)
  video.dispatchEvent(new Event("error"))
  await vi.waitFor(() => expect(play).toHaveBeenCalledOnce())
  expect(request).toHaveBeenCalledExactlyOnceWith(video.dataset.fallback, expect.anything())
  expect(video.src).toBe("blob:walkthrough")
  expect(error.hidden).toBe(true)
  expect(playback.disabled).toBe(false)
})

it("keeps retry and the original link available if the stream and docs route both fail", async () => {
  const { video, playback, surface, error, play, videoUrl } = publishedPlayer()
  play.mockRejectedValueOnce(new DOMException("Stream failed", "NotSupportedError"))
  const request = vi.fn().mockResolvedValue(new Response("<html>Unavailable</html>"))
  vi.stubGlobal("fetch", request)
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  surface.click()
  await vi.waitFor(() => expect(error.hidden).toBe(false))
  expect(request).toHaveBeenCalledOnce()
  expect(playback.textContent).toBe("Retry video")
  expect(error.querySelector("a")?.href).toBe(videoUrl)
  playback.click()
  expect(play).toHaveBeenCalledTimes(2)
  expect(error.hidden).toBe(true)
  expect(video.src).toBe(videoUrl)
})

it("keeps native controls until the custom player can handle playback", () => {
  document.body.innerHTML = renderWalkthroughEmbed(options)
  const video = document.querySelector("video")!
  expect(video.controls).toBe(true)
  Object.defineProperty(video, "textTracks", { value: [] })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(video.controls).toBe(true)
  expect(document.querySelector("[data-walkthrough-ready]")).toBeNull()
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
  expect(playback.textContent).toBe("Pause video")
  playback.click()
  expect(pause).toHaveBeenCalledOnce()
  vi.spyOn(video, "ended", "get").mockReturnValue(true)
  video.dispatchEvent(new Event("ended"))
  expect(surface.hasAttribute("data-playing")).toBe(false)
  expect(playback.textContent).toBe("Play video")
})

it("offers the direct MP4 and reloads a failed video on retry", () => {
  const { video, surface, playback, error } = player()
  const play = vi.spyOn(video, "play").mockResolvedValue()
  const load = vi.spyOn(video, "load").mockImplementation(() => {})
  Object.defineProperty(video, "error", { value: { code: 2 } })
  new Function(WALKTHROUGH_EMBED_SCRIPT)()
  expect(error.hidden).toBe(false)
  expect(error.querySelector("a")?.href).toBe(video.src)
  expect(playback.textContent).toBe("Retry video")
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

it("reserves space for every caption, including late loads, and keeps each player's controls independent", () => {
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
  expect(players[1]!.querySelectorAll("[data-cue]")).toHaveLength(0)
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
