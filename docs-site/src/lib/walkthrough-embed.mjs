/** @param {string} value */
export function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

/** @param {string} transcriptMarkdown @param {string} [disclosureLine] */
export function formatTranscriptHtml(transcriptMarkdown, disclosureLine) {
  return transcriptMarkdown.trim().split(/\r?\n\s*\r?\n/).flatMap(paragraph => {
    if (!paragraph || paragraph.startsWith("# ") || paragraph.trim() === disclosureLine?.trim()) return []
    const timing = /^\*\*([\d:.]+)\*\*\s+/.exec(paragraph)
    if (!timing) return [`<p>${escapeHtml(paragraph)}</p>`]
    return [`<p><strong>${escapeHtml(timing[1])}</strong> ${escapeHtml(paragraph.slice(timing[0].length))}</p>`]
  }).join("\n")
}

export const WALKTHROUGH_EMBED_STYLES = `
/* The docs header, menu button and mobile table of contents stay fixed. Links
   to the player land below them. */
.tv-walkthrough :is(.tv-walkthrough-stage, .tv-walkthrough-player) {
  scroll-margin-top: calc(var(--sl-nav-height, 3.5rem) + var(--sl-mobile-toc-height, 3rem) + 1rem);
}
@media (min-width: 50rem) {
  .tv-walkthrough :is(.tv-walkthrough-stage, .tv-walkthrough-player) {
    scroll-margin-top: calc(var(--sl-nav-height, 3.5rem) + 1rem);
  }
}
.tv-walkthrough {
  max-inline-size: var(--sl-content-width, 48rem);
  min-inline-size: 0;
  margin-inline: auto;
  color: var(--sl-color-text, #2b2927);
  overflow-wrap: anywhere;
}
.tv-walkthrough h1 {
  margin: 0 0 1rem;
  color: var(--sl-color-white, #161514);
  font-size: clamp(1.5rem, 3.5vw, var(--sl-text-h1, 3rem));
  font-weight: 400;
  line-height: 1.2;
}
.tv-walkthrough .tv-walkthrough-title {
  margin: 0 0 .75rem;
  color: var(--sl-color-white, #161514);
  font-size: 1.125rem;
  font-weight: 550;
  line-height: 1.35;
}
.tv-walkthrough .tv-walkthrough-player {
  container-type: inline-size;
}
.tv-walkthrough .tv-walkthrough-disclosure {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: .25rem .75rem;
  margin: 0 0 .75rem;
  padding: .5rem .75rem;
  border-radius: var(--tv-radius-sm, .625rem);
  background: var(--tv-caution-bg, #fdf4df);
  color: var(--tv-caution-accent, #7a4c00);
  font-size: .875rem;
  line-height: 1.45;
}
.tv-walkthrough .tv-walkthrough-stage {
  margin: 0;
}
/* Leave the browser controls available until the custom player is ready. */
.tv-walkthrough:not([data-walkthrough-ready]) :is(.tv-walkthrough-controls, .tv-walkthrough-caption-bar, .tv-walkthrough-surface) {
  display: none;
}
.tv-walkthrough .tv-walkthrough-frame {
  position: relative;
  min-height: 0;
}
@media (min-width: 48rem) {
  .tv-walkthrough .tv-walkthrough-stage[data-aspect-ratio="9:16"] {
    max-inline-size: min(100%, max(18rem, calc((100svh - 9rem) * 9 / 16)));
    margin-inline: auto;
  }
}
.tv-walkthrough video {
  display: block;
  width: 100%;
  height: auto;
  background: var(--tv-ink, #161514);
  border-radius: var(--tv-radius-sm, .625rem) var(--tv-radius-sm, .625rem) 0 0;
}
.tv-walkthrough video::cue {
  background: var(--tv-ink, #161514);
  color: #f7f5f2;
}
.tv-walkthrough .tv-walkthrough-caption-bar {
  box-sizing: border-box;
  min-height: 3em;
  display: grid;
  place-items: center;
  margin: 0;
  padding: .625rem 1rem;
  border-radius: 0 0 var(--tv-radius-sm, .625rem) var(--tv-radius-sm, .625rem);
  background: var(--tv-ink, #161514);
  color: #f7f5f2;
  font-size: clamp(1.25rem, 3.5cqi, 1.5rem);
  font-weight: 500;
  line-height: 1.3;
  text-align: center;
  text-wrap: balance;
  white-space: pre-line;
  overflow-wrap: break-word;
}
.tv-walkthrough .tv-walkthrough-caption-bar span {
  grid-area: 1 / 1;
  min-width: 0;
  max-width: 100%;
}
.tv-walkthrough .tv-walkthrough-caption-bar [data-cue]::before {
  content: attr(data-cue);
  visibility: hidden;
}
.tv-walkthrough .tv-walkthrough-caption-bar[data-captions-active="false"] span {
  visibility: hidden;
}
.tv-walkthrough .tv-walkthrough-controls {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;
  margin-block: .75rem;
}
.tv-walkthrough .tv-walkthrough-seek {
  flex: 1 0 100%;
  display: flex;
  align-items: center;
  gap: .75rem;
  font-variant-numeric: tabular-nums;
}
.tv-walkthrough input[type="range"] {
  flex: 1;
  min-width: 0;
  min-height: 2rem;
  accent-color: var(--tv-clay, #bb543a);
}
.tv-walkthrough .tv-walkthrough-player:fullscreen {
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: .5rem;
  background: var(--tv-ink, #161514);
  color: #f7f5f2;
}
.tv-walkthrough .tv-walkthrough-player:fullscreen .tv-walkthrough-stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  min-height: 0;
  max-inline-size: none;
  margin: 0;
}
.tv-walkthrough .tv-walkthrough-player:fullscreen video {
  height: 100%;
  min-height: 0;
  object-fit: contain;
}
.tv-walkthrough .tv-walkthrough-player:fullscreen .tv-walkthrough-caption-bar {
  font-size: clamp(1.25rem, min(2.5vw, 4svh), 2.5rem);
}
.tv-walkthrough .tv-walkthrough-player:fullscreen .tv-walkthrough-controls {
  margin: .25rem 0 0;
}
.tv-walkthrough button {
  min-height: 2.5rem;
  min-width: 8.25em;
  max-width: 100%;
  padding: .35rem .75rem;
  border: 0;
  border-radius: 999px;
  background: var(--tv-surface, #f4f3f1);
  color: var(--sl-color-white, #161514);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
.tv-walkthrough button:hover {
  background: var(--tv-surface-2, #eeece9);
}
.tv-walkthrough button[aria-pressed="true"] {
  background: var(--tv-clay, #bb543a);
  color: #fff;
}
.tv-walkthrough button[aria-pressed="true"]:hover {
  background: var(--tv-clay-hover, #a84830);
}
.tv-walkthrough button.tv-walkthrough-surface {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  border-radius: var(--tv-radius-sm, .625rem) var(--tv-radius-sm, .625rem) 0 0;
  background: transparent;
  outline-offset: -4px;
}
.tv-walkthrough .tv-walkthrough-surface span {
  position: absolute;
  bottom: 5%;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: .5rem;
  padding: .5rem 1.125rem;
  color: white;
  background: var(--tv-clay, #bb543a);
  border: 1px solid #ffffff80;
  border-radius: 999px;
  box-shadow: 0 2px 8px #0004;
  font-weight: 600;
}
.tv-walkthrough .tv-walkthrough-surface span::before {
  content: "";
  border-block: .4em solid transparent;
  border-left: .65em solid currentColor;
}
.tv-walkthrough .tv-walkthrough-surface:hover span {
  background: var(--tv-clay-hover, #a84830);
}
.tv-walkthrough .tv-walkthrough-surface[data-playing] span {
  display: none;
}
.tv-walkthrough .tv-walkthrough-error {
  grid-area: 1 / 1;
  font-size: 1rem;
}
.tv-walkthrough .tv-walkthrough-error a {
  color: inherit;
  text-decoration: underline;
}
.tv-walkthrough .tv-walkthrough-caption-bar:has(.tv-walkthrough-error:not([hidden])) span {
  visibility: hidden;
}
.tv-walkthrough :is(button, summary, input):focus-visible {
  outline: 2px solid var(--tv-focus, #bb543a);
  outline-offset: 2px;
}
.tv-walkthrough .tv-walkthrough-transcript {
  margin-top: 1.25rem;
  padding: .75rem 1rem;
  border-radius: var(--tv-radius-md, 1rem);
  background: var(--tv-surface, #f4f3f1);
}
.tv-walkthrough .tv-walkthrough-transcript summary {
  cursor: pointer;
  margin: 0;
  color: var(--sl-color-white, #161514);
  font-weight: 500;
}
.tv-walkthrough .tv-walkthrough-transcript p {
  margin: .5rem 0 0;
}
@container (max-width: 30rem) {
  .tv-walkthrough .tv-walkthrough-caption-bar {
    font-size: 1.125rem;
    padding: .5rem .75rem;
  }
  .tv-walkthrough .tv-walkthrough-controls { gap: .25rem; }
  .tv-walkthrough button {
    flex: 1;
    min-width: 0;
    font-size: .875rem;
    padding-inline: .125rem;
  }
}
@media (max-height: 30rem) {
  .tv-walkthrough .tv-walkthrough-player:fullscreen .tv-walkthrough-seek { flex: 1 1 11rem; }
  .tv-walkthrough .tv-walkthrough-player:fullscreen button { font-size: .875rem; padding-inline: .5rem; }
  .tv-walkthrough .tv-walkthrough-player:fullscreen .tv-walkthrough-caption-bar { padding-block: .25rem; }
}
`

export const WALKTHROUGH_EMBED_SCRIPT = `
(() => {
  // Runs where it is included and again once the page has parsed, so players further down the page,
  // such as one under a section heading, are set up too. Ready players are skipped.
  const setUp = () => {
  for (const embed of document.querySelectorAll(".tv-walkthrough:not([data-walkthrough-ready])")) {
    const video = embed.querySelector("video");
    const track = video.textTracks[0];
    if (!track) continue;
    const bar = embed.querySelector(".tv-walkthrough-caption-bar");
    const captionText = bar.querySelector("span");
    const captions = embed.querySelector("#caption-toggle");
    const playback = embed.querySelector("#playback-toggle");
    const surface = embed.querySelector(".tv-walkthrough-surface");
    const error = embed.querySelector(".tv-walkthrough-error");
    const seek = embed.querySelector("#walkthrough-seek");
    const timeLabel = embed.querySelector("#walkthrough-time");
    const player = embed.querySelector(".tv-walkthrough-player");
    const fullscreenButton = embed.querySelector("#fullscreen-toggle");
    let captionsEnabled = true;

    // Keep the first embed's anchors and give subsequent instances distinct IDs.
    for (const element of [embed, ...embed.querySelectorAll("[id]")]) {
      if (document.getElementById(element.id) === element) continue;
      const base = element.id;
      let suffix = 2;
      while (document.getElementById(base + "-" + suffix)) suffix++;
      element.id = base + "-" + suffix;
    }

    function cueText(cue) {
      return (cue.getCueAsHTML?.().textContent ?? cue.text).trim();
    }

    // Let the browser size one grid cell to the tallest cue at this width and font.
    // This keeps the video and controls still across cue changes, gaps and CC toggles.
    function reserveCaptionSpace() {
      for (const cue of Array.from(track.cues ?? [])) {
        const sizingCue = document.createElement("span");
        sizingCue.setAttribute("aria-hidden", "true");
        sizingCue.dataset.cue = cueText(cue);
        bar.append(sizingCue);
      }
    }
    const trackElement = video.querySelector("track");
    if (trackElement.readyState === HTMLTrackElement.LOADED) reserveCaptionSpace();
    else trackElement.addEventListener("load", reserveCaptionSpace, { once: true });

    function syncCaptionText() {
      const text = Array.from(track.activeCues ?? [], cueText).filter(Boolean).join("\\n");
      if (captionText.textContent !== text) captionText.textContent = text;
    }

    function syncTrackMode() {
      track.mode = captionsEnabled && video.webkitDisplayingFullscreen ? "showing" : "hidden";
      syncCaptionText();
    }

    function formatTime(seconds) {
      const time = Math.max(0, Math.floor(seconds || 0));
      return Math.floor(time / 60) + ":" + String(time % 60).padStart(2, "0");
    }

    function syncSeek() {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      seek.disabled = false;
      seek.max = String(video.duration);
      if (!seek.matches(":active")) seek.value = String(video.currentTime);
      const label = formatTime(video.currentTime) + " / " + formatTime(video.duration);
      seek.setAttribute("aria-valuetext", label.replace(" / ", " of "));
      timeLabel.textContent = label;
    }

    function syncFullscreen() {
      const active = document.fullscreenElement === player || Boolean(video.webkitDisplayingFullscreen);
      fullscreenButton.setAttribute("aria-pressed", String(active));
      fullscreenButton.textContent = active ? "Exit fullscreen" : "Fullscreen";
      syncTrackMode();
    }

    function syncPlayback() {
      const playing = error.hidden && !video.paused && !video.ended;
      playback.setAttribute("aria-pressed", String(playing));
      playback.textContent = !error.hidden ? "Retry video" : playing ? "Pause video" : "Play video";
      surface.toggleAttribute("data-playing", playing);
      surface.setAttribute("aria-label", !error.hidden ? "Retry walkthrough" : playing ? "Pause walkthrough" : "Play walkthrough");
      surface.querySelector("span").textContent = error.hidden ? "Play" : "Retry";
    }

    function showError() {
      error.hidden = false;
      syncPlayback();
    }

    async function togglePlayback() {
      if (!error.hidden) {
        error.hidden = true;
        if (video.error) video.load();
      } else if (!video.paused && !video.ended) {
        video.pause();
        return;
      }
      // The caption bar and controls can be below the fold on a laptop.
      if (player.getBoundingClientRect().bottom > window.innerHeight && !document.fullscreenElement) {
        player.scrollIntoView({ block: "nearest", behavior: "instant" });
      }
      try {
        await video.play();
      } catch (reason) {
        // A second click can pause playback while the first play is still pending.
        if (reason.name !== "AbortError") showError();
      }
    }

    syncTrackMode();
    syncPlayback();
    syncSeek();
    const canFullscreen = document.fullscreenEnabled && typeof player.requestFullscreen === "function";
    fullscreenButton.disabled = !canFullscreen && typeof video.webkitEnterFullscreen !== "function";
    track.addEventListener("cuechange", syncCaptionText);
    for (const event of ["loadedmetadata", "durationchange", "seeked", "timeupdate"]) video.addEventListener(event, () => {
      syncCaptionText();
      syncSeek();
    });
    document.addEventListener("fullscreenchange", syncFullscreen);
    for (const event of ["webkitbeginfullscreen", "webkitendfullscreen"]) video.addEventListener(event, syncFullscreen);
    seek.addEventListener("input", () => { video.currentTime = seek.valueAsNumber; });
    fullscreenButton.addEventListener("click", async () => {
      try {
        if (document.fullscreenElement === player) await document.exitFullscreen();
        else if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen();
        else if (canFullscreen) await player.requestFullscreen();
        else video.webkitEnterFullscreen();
      } catch {
        syncFullscreen();
      }
    });
    captions.addEventListener("click", () => {
      captionsEnabled = !captionsEnabled;
      captions.setAttribute("aria-pressed", String(captionsEnabled));
      captions.textContent = captionsEnabled ? "Captions: On" : "Captions: Off";
      // Hide the text visually and from assistive technology while retaining its measured space.
      bar.dataset.captionsActive = String(captionsEnabled);
      syncTrackMode();
    });
    surface.addEventListener("click", togglePlayback);
    playback.addEventListener("click", togglePlayback);
    video.addEventListener("error", showError);
    for (const event of ["play", "pause", "ended"]) video.addEventListener(event, syncPlayback);
    if (video.error) showError();
    video.controls = false;
    embed.dataset.walkthroughReady = "";
  }
  };
  setUp();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setUp, { once: true });
})();
`

/**
 * @param {{ title: string, videoUrl: string, posterUrl: string, captionsUrl: string,
 *   transcriptHtml?: string, disclosureLine?: string, disclosureBadge?: string, showHeading?: boolean, showTranscript?: boolean,
 *   aspectRatio?: "16:9" | "9:16" }} options
 */
export function renderWalkthroughEmbed({
  title, videoUrl, posterUrl, captionsUrl, transcriptHtml = "", disclosureLine, disclosureBadge, showHeading = true, showTranscript = true,
  aspectRatio = "16:9",
}) {
  const [width, height] = aspectRatio === "9:16" ? [1080, 1920] : [1920, 1080]
  const disclosure = disclosureBadge || disclosureLine
    ? `<div id="walkthrough-disclosure" class="tv-walkthrough-disclosure" role="note">
    ${disclosureBadge ? `<strong>${escapeHtml(disclosureBadge)}</strong>` : ""}
    ${disclosureLine && disclosureLine !== disclosureBadge ? `<span>${escapeHtml(disclosureLine)}</span>` : ""}
  </div>` : ""

  return `<article id="walkthrough-embed" class="tv-walkthrough not-content">
  ${showHeading ? `<h1>${escapeHtml(title)}</h1>` : `<p class="tv-walkthrough-title">${escapeHtml(title)}</p>`}
  ${disclosure}
  <div class="tv-walkthrough-player">
    <div id="walkthrough-stage" class="tv-walkthrough-stage" data-aspect-ratio="${aspectRatio}">
      <div class="tv-walkthrough-frame">
        <video id="walkthrough-video" aria-label="${escapeHtml(title)}" controls muted playsinline preload="metadata" crossorigin="anonymous" poster="${escapeHtml(posterUrl)}" src="${escapeHtml(videoUrl)}" width="${width}" height="${height}">
          <track id="walkthrough-captions" kind="captions" srclang="en" label="English" src="${escapeHtml(captionsUrl)}" default>
        </video>
        <button type="button" class="tv-walkthrough-surface" aria-label="Play walkthrough"><span>Play</span></button>
      </div>
      <div id="walkthrough-caption-bar" class="tv-walkthrough-caption-bar" role="region" aria-label="Captions" aria-live="polite" data-captions-active="true">
        <span></span>
        <div class="tv-walkthrough-error" hidden>Video unavailable. <a href="${escapeHtml(videoUrl)}">Open the MP4 directly</a></div>
      </div>
    </div>
    <div id="walkthrough-controls" class="tv-walkthrough-controls">
      <div class="tv-walkthrough-seek">
        <input id="walkthrough-seek" type="range" aria-label="Seek video" min="0" max="0" step="0.01" value="0" disabled>
        <span id="walkthrough-time" aria-hidden="true">0:00 / 0:00</span>
      </div>
      <button id="playback-toggle" type="button" aria-pressed="false">Play video</button>
      <button id="caption-toggle" type="button" aria-pressed="true">Captions: On</button>
      <button id="fullscreen-toggle" type="button" aria-pressed="false">Fullscreen</button>
    </div>
  </div>
  ${showTranscript && transcriptHtml ? `<details id="walkthrough-transcript" class="tv-walkthrough-transcript">
    <summary id="transcript-heading">Transcript</summary>
    ${disclosureLine ? `<p>${escapeHtml(disclosureLine)}</p>` : ""}
    ${transcriptHtml}
  </details>` : ""}
</article>`
}
