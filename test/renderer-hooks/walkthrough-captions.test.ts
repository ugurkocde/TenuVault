import { afterEach, expect, it } from "vitest"
import { formatTranscriptHtml, renderWalkthroughEmbed, WALKTHROUGH_EMBED_SCRIPT } from "../../docs-site/src/lib/walkthrough-embed"

afterEach(() => document.body.replaceChildren())

it("reserves space for every caption, including late loads, and keeps each player's controls independent", () => {
  const options = {
    title: "Check a backup",
    videoUrl: "video.mp4",
    posterUrl: "poster.png",
    captionsUrl: "captions.vtt",
    transcriptHtml: formatTranscriptHtml("# Check a backup\n\n**00:00:02.400** Open Backup & Restore."),
  }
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
