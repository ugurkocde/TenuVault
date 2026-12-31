/** @param {string} value */
export function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

/** @param {string} transcriptMarkdown @param {string} [disclosureLine] */
export function formatTranscriptHtml(transcriptMarkdown, disclosureLine) {
  return transcriptMarkdown.trim().split(/\r?\n\s*\r?\n/).flatMap(paragraph => {
    if (!paragraph || paragraph.startsWith("# ") || paragraph.trim() === disclosureLine?.trim()) return []
    const timing = /^\*\*((?:\d+:)?\d+:\d\d(?:\.\d+)?)\*\*\s+/.exec(paragraph)
    if (!timing) return [`<p>${escapeHtml(paragraph)}</p>`]
    const seconds = timing[1].split(":").reduce((total, part) => total * 60 + Number(part), 0)
    return [`<p data-start="${seconds}"><strong>${timing[1]}</strong> ${escapeHtml(paragraph.slice(timing[0].length))}</p>`]
  }).join("\n")
}

export const WALKTHROUGH_EMBED_STYLES = `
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
  line-height: 1.45;
}
.tv-walkthrough .tv-walkthrough-player {
  --player-bg: #191716;
  --player-fg: #fffaf6;
  --player-accent: #fa8664;
  container-type: inline-size;
  background: var(--player-bg);
  color: var(--player-fg);
  color-scheme: dark;
  border-radius: var(--tv-radius-md, 1rem);
  overflow: hidden;
  box-shadow: 0 1px 3px #20151220, 0 8px 24px -12px #20151242;
}
.tv-walkthrough .tv-walkthrough-stage {
  margin: 0;
  scroll-margin-top: 1rem;
}
/* Leave native controls in charge until the custom player is ready. */
.tv-walkthrough:not([data-walkthrough-ready]) :is(.tv-walkthrough-controls, .tv-walkthrough-caption-bar, .tv-walkthrough-surface) {
  display: none;
}
/* The poster and the first frame need the same space below the video. */
.tv-walkthrough .tv-walkthrough-player:not([data-started]) .tv-walkthrough-caption-bar {
  visibility: hidden;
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
}
.tv-walkthrough video::cue {
  background: #191716;
  color: white;
}
.tv-walkthrough button {
  appearance: none;
  border: 0;
  margin: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.tv-walkthrough button.tv-walkthrough-surface {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.tv-walkthrough .tv-walkthrough-player:not([data-started]) .tv-walkthrough-surface {
  background: linear-gradient(transparent 76%, var(--player-bg));
}
.tv-walkthrough .tv-walkthrough-caption-bar {
  box-sizing: border-box;
  display: grid;
  place-items: center;
  margin: 0;
  padding: .625rem 1rem;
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
  min-height: 1lh;
  min-width: 0;
  max-width: 100%;
}
.tv-walkthrough .tv-walkthrough-caption-bar [data-cue]::before {
  content: attr(data-cue);
  visibility: hidden;
}
.tv-walkthrough .tv-walkthrough-caption-bar[data-captions-active="false"] span,
.tv-walkthrough .tv-walkthrough-caption-bar:has(.tv-walkthrough-error:not([hidden])) span {
  visibility: hidden;
}
.tv-walkthrough .tv-walkthrough-error,
.tv-walkthrough .tv-walkthrough-loading {
  grid-area: 1 / 1;
  font-size: 1rem;
}
.tv-walkthrough .tv-walkthrough-loading {
  visibility: hidden;
  font-variant-numeric: tabular-nums;
}
/* Keep the current instruction during brief buffering and the poster clear during long downloads. */
.tv-walkthrough .tv-walkthrough-caption-bar[aria-busy="true"] > span:first-child {
  visibility: hidden;
  transition: visibility 0s .4s;
}
.tv-walkthrough .tv-walkthrough-caption-bar[aria-busy="true"] .tv-walkthrough-loading {
  visibility: visible;
  transition: visibility 0s .4s;
}
.tv-walkthrough .tv-walkthrough-error a {
  color: var(--player-accent);
  text-underline-offset: .16em;
}
.tv-walkthrough .tv-walkthrough-controls {
  display: flex;
  align-items: center;
  gap: .125rem;
  padding: .375rem .875rem .875rem;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.tv-walkthrough .tv-walkthrough-controls :is(button, select) {
  flex: none;
  display: grid;
  place-items: center;
  width: 2.75rem;
  height: 2.75rem;
  border-radius: .625rem;
}
.tv-walkthrough .tv-walkthrough-controls select {
  appearance: none;
  cursor: pointer;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: .9375rem;
  font-weight: 600;
  letter-spacing: -.025em;
  text-align: center;
  text-align-last: center;
  width: 3.25rem;
  padding: 0;
  border: 0;
}
.tv-walkthrough .tv-walkthrough-controls option {
  background: var(--player-bg);
}
.tv-walkthrough .tv-walkthrough-controls :is(button, select):hover {
  background: #ffffff19;
}
.tv-walkthrough .tv-walkthrough-controls :is(:disabled, [aria-disabled="true"]) {
  opacity: .6;
  cursor: default;
}
.tv-walkthrough .tv-walkthrough-controls .tv-play svg {
  background: var(--player-fg);
  color: var(--player-bg);
  width: 2.375rem;
  height: 2.375rem;
  border-radius: 50%;
  padding: .5rem;
  box-sizing: border-box;
}
.tv-walkthrough .tv-walkthrough-controls .tv-play {
  border-radius: 50%;
}
.tv-walkthrough .tv-play [data-icon],
.tv-walkthrough [aria-pressed="false"] [data-icon="shrink"],
.tv-walkthrough [aria-pressed="true"] [data-icon="expand"] {
  display: none;
}
.tv-walkthrough .tv-play[data-action="Play"] [data-icon="play"],
.tv-walkthrough .tv-play[data-action="Pause"] [data-icon="pause"],
.tv-walkthrough .tv-play[data-action="Retry"] [data-icon="retry"],
.tv-walkthrough .tv-play[data-action="Loading"] [data-icon="loading"] {
  display: block;
}
.tv-walkthrough .tv-cc[aria-pressed="true"] svg {
  fill: var(--player-fg);
  color: var(--player-bg);
}
.tv-walkthrough .tv-time {
  margin-inline: .5rem;
  font-size: .875rem;
  font-weight: 500;
  white-space: nowrap;
}
.tv-walkthrough .tv-time span {
  color: #bfb9b5;
}
.tv-walkthrough input[type="range"] {
  --track: linear-gradient(to right, var(--player-accent) var(--progress, 0%), #635e5b var(--progress, 0%));
  appearance: none;
  background: transparent;
  flex: 1;
  min-width: 0;
  height: 2.75rem;
  margin: 0 .75rem;
  padding: 0;
  border: 0;
  cursor: pointer;
  accent-color: var(--player-accent);
}
.tv-walkthrough input[type="range"]::-webkit-slider-runnable-track {
  height: .25rem;
  background: var(--track);
  border-radius: 1rem;
}
.tv-walkthrough input[type="range"]::-moz-range-track {
  height: .25rem;
  background: var(--track);
  border-radius: 1rem;
}
.tv-walkthrough input[type="range"]::-webkit-slider-thumb {
  appearance: none;
  width: .8125rem;
  height: .8125rem;
  margin-top: -.28125rem;
  background: var(--player-accent);
  border-radius: 50%;
}
.tv-walkthrough input[type="range"]::-moz-range-thumb {
  width: .8125rem;
  height: .8125rem;
  background: var(--player-accent);
  border: none;
  border-radius: 50%;
}
.tv-walkthrough .tv-walkthrough-player :focus-visible {
  outline: 2px solid var(--player-accent);
  outline-offset: -2px;
}
.tv-walkthrough .tv-walkthrough-player:fullscreen {
  display: flex;
  flex-direction: column;
  justify-content: center;
  border-radius: 0;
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
.tv-walkthrough .tv-walkthrough-transcript {
  margin-top: .5rem;
  font-size: .9375rem;
}
.tv-walkthrough .tv-walkthrough-transcript summary {
  display: flex;
  align-items: center;
  gap: .5rem;
  min-height: 2.75rem;
  padding-inline: .25rem;
  list-style: none;
  cursor: pointer;
  color: var(--sl-color-gray-2, #44403c);
  font-weight: 500;
}
.tv-walkthrough .tv-walkthrough-transcript summary::-webkit-details-marker { display: none; }
.tv-walkthrough .tv-walkthrough-transcript summary:hover { color: var(--sl-color-text-accent, #a84830); }
.tv-walkthrough .tv-walkthrough-transcript[open] summary svg:last-child { transform: rotate(180deg); }
.tv-walkthrough .tv-walkthrough-transcript p { margin: .5rem 0; }
.tv-walkthrough[data-walkthrough-ready] .tv-walkthrough-transcript p[data-start] { margin: 0; }
.tv-walkthrough .tv-walkthrough-transcript button {
  display: grid;
  grid-template-columns: 3.75rem 1fr;
  width: 100%;
  min-height: 2.75rem;
  padding: .5rem;
  text-align: left;
  align-items: baseline;
  border-radius: .5rem;
}
.tv-walkthrough .tv-walkthrough-transcript button:is(:hover, :focus-visible) {
  background: var(--tv-surface, #f4f3f1);
}
.tv-walkthrough .tv-walkthrough-transcript strong {
  font-variant-numeric: tabular-nums;
  font-size: .875rem;
  font-weight: 500;
  color: var(--sl-color-text-accent, #a84830);
}
.tv-walkthrough .tv-walkthrough-transcript button strong::before {
  content: "";
  display: inline-block;
  margin-right: .4rem;
  border-block: .3em solid transparent;
  border-left: .45em solid currentColor;
}
@container (max-width: 30rem) {
  .tv-walkthrough .tv-walkthrough-caption-bar {
    font-size: 1.125rem;
    padding: .5rem .75rem;
  }
  .tv-walkthrough .tv-walkthrough-controls {
    flex-wrap: wrap;
    padding: 0 .625rem .5rem;
    gap: 0;
  }
  .tv-walkthrough .tv-time {
    margin-inline: .25rem auto;
    font-size: .8125rem;
  }
  .tv-walkthrough .tv-walkthrough-controls input[type="range"] {
    order: -1;
    flex: 1 0 calc(100% - 1rem);
    margin: 0 .5rem;
    height: 2rem;
  }
}
@container (max-width: 19rem) {
  .tv-walkthrough .tv-walkthrough-controls { padding-inline: .25rem; }
}
@media (max-height: 30rem) {
  .tv-walkthrough .tv-walkthrough-player:fullscreen .tv-walkthrough-caption-bar { padding-block: .25rem; }
}
@media (prefers-reduced-motion: no-preference) {
  .tv-walkthrough .tv-play svg,
  .tv-walkthrough .tv-walkthrough-transcript summary svg { transition: transform .16s ease; }
  .tv-walkthrough .tv-play:hover svg,
  .tv-walkthrough .tv-walkthrough-player:has(.tv-walkthrough-surface:hover) .tv-play svg { transform: scale(1.08); }
  .tv-walkthrough [data-icon="loading"] {
    transform-origin: center;
    animation: tv-spin .8s linear infinite;
  }
}
@keyframes tv-spin { to { transform: rotate(1turn); } }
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
    const speed = embed.querySelector("select");
    const player = embed.querySelector(".tv-walkthrough-player");
    const fullscreenButton = embed.querySelector("#fullscreen-toggle");
    let captionsEnabled = true;
    const stream = video.src;
    let playRequested = false;
    let loadingFile = false;
    let fileUrl;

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

    // Let one grid cell fit the tallest instruction at the current width and font.
    // The transcript is available immediately, even when the track loads after Play.
    const sizingTexts = new Set();
    function reserveCaption(text) {
      if (sizingTexts.has(text)) return;
      sizingTexts.add(text);
      const sizingCue = document.createElement("span");
      sizingCue.setAttribute("aria-hidden", "true");
      sizingCue.dataset.cue = text;
      bar.append(sizingCue);
    }
    function reserveTrackCaptions() {
      for (const cue of Array.from(track.cues ?? [])) reserveCaption(cueText(cue));
    }
    const trackElement = video.querySelector("track");
    if (trackElement.readyState === HTMLTrackElement.LOADED) reserveTrackCaptions();
    else trackElement.addEventListener("load", reserveTrackCaptions, { once: true });

    function syncCaptionText() {
      // At a step boundary the browser can still list the previous cue.
      // Walkthroughs display one instruction at a time, in start-time order.
      const active = track.activeCues;
      const text = active?.length ? cueText(active[active.length - 1]) : "";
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
      seek.style.setProperty("--progress", (100 * seek.valueAsNumber / video.duration) + "%");
      const current = formatTime(seek.valueAsNumber);
      const duration = formatTime(video.duration);
      seek.setAttribute("aria-valuetext", current + " of " + duration);
      timeLabel.firstChild.textContent = current;
      timeLabel.lastChild.textContent = " / " + duration;
    }

    function labelButton(button, label) {
      button.setAttribute("aria-label", label);
      button.title = label;
    }

    function syncFullscreen() {
      const active = document.fullscreenElement === player || Boolean(video.webkitDisplayingFullscreen);
      if (!active && fullscreenButton.getAttribute("aria-pressed") === "true") {
        // After the browser restores the page, keep this player's controls in view.
        requestAnimationFrame(() => player.scrollIntoView({ block: "nearest", behavior: "instant" }));
      }
      fullscreenButton.setAttribute("aria-pressed", String(active));
      labelButton(fullscreenButton, active ? "Exit fullscreen" : "Fullscreen");
      syncTrackMode();
    }

    function syncPlayback() {
      const playing = !loadingFile && error.hidden && !video.error && !video.paused && !video.ended;
      const action = loadingFile ? "Loading" : !error.hidden ? "Retry" : playing ? "Pause" : "Play";
      // Keep keyboard focus on Play during recovery, including transcript jumps.
      playback.setAttribute("aria-disabled", String(loadingFile));
      surface.disabled = loadingFile;
      playback.setAttribute("aria-pressed", String(playing));
      playback.dataset.action = action;
      labelButton(playback, action + " video");
      surface.toggleAttribute("data-playing", playing);
      bar.setAttribute("aria-busy", String(loadingFile || (playing && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA)));
      surface.setAttribute("aria-label", action + " walkthrough");
    }

    function showError() {
      playRequested = false;
      player.dataset.started = "";
      error.hidden = false;
      syncPlayback();
    }

    async function playVideo() {
      const src = video.src;
      try {
        await video.play();
      } catch (reason) {
        // A source change or a second tap can interrupt a pending play.
        if (src !== video.src || reason.name === "AbortError") return;
        if (reason.name === "NotSupportedError" || video.error) mediaFailed();
        else if (reason.name === "NotAllowedError") {
          // Recovery can outlast the tap that allowed playback. The file is
          // fine, so offer Play again instead of reporting it unavailable.
          playRequested = false;
          syncPlayback();
        } else showError();
      }
    }

    async function downloadRecoveryFile() {
      // A slow connection can take more than 30 seconds to transfer a whole
      // walkthrough. Only time out when the connection stops making progress.
      const controller = new AbortController();
      const message = bar.querySelector(".tv-walkthrough-loading");
      const loadingText = message.textContent;
      let timeout;
      function resetTimeout() {
        clearTimeout(timeout);
        timeout = setTimeout(() => controller.abort(), 30000);
      }
      resetTimeout();
      try {
        const response = await fetch(video.dataset.fallback, { signal: controller.signal });
        if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("video/mp4") || !response.body) {
          throw new Error("Walkthrough MP4 unavailable");
        }
        const total = Number(response.headers.get("content-length"));
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetTimeout();
          chunks.push(value);
          received += value.byteLength;
          if (total > 0) {
            const progress = "Loading video… " + Math.min(100, Math.floor(100 * received / total)) + "%";
            if (message.textContent !== progress) message.textContent = progress;
          }
        }
        if (!received) throw new Error("Empty walkthrough MP4");
        return new Blob(chunks, { type: "video/mp4" });
      } finally {
        clearTimeout(timeout);
        message.textContent = loadingText;
      }
    }

    async function mediaFailed() {
      if (loadingFile) return;
      if (!video.dataset.fallback || fileUrl) {
        showError();
        return;
      }
      const position = video.currentTime;
      if (video.src === stream) {
        // Stream through the docs origin first. Safari can reject an MP4 from
        // an object URL that it plays normally over HTTP.
        video.src = video.dataset.fallback;
        if (position > 0) video.currentTime = position;
        if (playRequested) playVideo();
        return;
      }
      // A metadata preload can fail before the first tap. Only download the
      // complete file on demand, as a last resort without byte-range requests.
      if (!playRequested) return;
      loadingFile = true;
      syncPlayback();
      try {
        fileUrl = URL.createObjectURL(await downloadRecoveryFile());
        video.src = fileUrl;
        if (position > 0) video.currentTime = position;
      } catch {
        showError();
        return;
      } finally {
        loadingFile = false;
        syncPlayback();
      }
      playVideo();
    }

    function revealPlayer() {
      player.dataset.started = "";
      if (!document.fullscreenElement) player.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    }

    function togglePlayback() {
      if (loadingFile) return;
      if (!error.hidden) {
        error.hidden = true;
        if (video.error && video.src !== stream) {
          if (fileUrl) URL.revokeObjectURL(fileUrl);
          fileUrl = undefined;
          video.src = stream;
        } else if (video.error) video.load();
      } else if (!video.paused && !video.ended && !video.error) {
        playRequested = false;
        video.pause();
        return;
      }
      // The lower button can be the only part of the player still on screen.
      revealPlayer();
      playRequested = true;
      if (video.error && video.dataset.fallback) mediaFailed();
      else playVideo();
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
    function seekVideo() {
      player.dataset.started = "";
      video.currentTime = seek.valueAsNumber;
      syncSeek();
    }
    seek.addEventListener("input", seekVideo);
    seek.addEventListener("keydown", event => {
      // Keep subsecond pointer precision but make each arrow press audible on a screen reader.
      const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
      if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      seek.valueAsNumber += step;
      seekVideo();
    });
    speed.addEventListener("change", () => {
      // Loading the recovery MP4 resets playbackRate to defaultPlaybackRate.
      video.defaultPlaybackRate = video.playbackRate = Number(speed.value);
    });
    // Keep a readable static transcript when only native controls are available.
    for (const step of embed.querySelectorAll(".tv-walkthrough-transcript p[data-start]")) {
      reserveCaption(step.lastChild.textContent.trim());
      const start = Number(step.dataset.start);
      const jump = document.createElement("button");
      jump.type = "button";
      step.querySelector("strong").textContent = formatTime(start);
      jump.append(...step.childNodes);
      step.append(jump);
      jump.addEventListener("click", () => {
        if (loadingFile) return;
        video.currentTime = start;
        if (video.paused || video.ended || video.error) togglePlayback();
        else revealPlayer();
        playback.focus({ preventScroll: true });
      });
    }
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
      labelButton(captions, captionsEnabled ? "Captions: On" : "Captions: Off");
      // Hide the text visually and from assistive technology while retaining its measured space.
      bar.dataset.captionsActive = String(captionsEnabled);
      syncTrackMode();
    });
    surface.addEventListener("click", togglePlayback);
    playback.addEventListener("click", togglePlayback);
    video.addEventListener("error", () => {
      // Changing the source clears the error, so ignore a late event from the previous one.
      if (video.error) mediaFailed();
    });
    for (const event of ["play", "playing", "waiting", "pause", "ended"]) video.addEventListener(event, syncPlayback);
    if (video.error) mediaFailed();
    video.controls = false;
    embed.dataset.walkthroughReady = "";
  }
  };
  setUp();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setUp, { once: true });
})();
`

// Only Vercel serves the matching rewrite. Local previews and standalone
// embeds still need the original URLs and CORS for external caption tracks.
const storage = "https://fc6nl0fsyd8n2sy1.public.blob.vercel-storage.com"

// Inline icons keep the standalone and section players independent of icon fonts.
const controls = `<div id="walkthrough-controls" class="tv-walkthrough-controls">
  <button id="playback-toggle" type="button" class="tv-play" aria-pressed="false" aria-label="Play video" data-action="Play"><svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
    <path data-icon="play" d="M6.5 4.9a1.4 1.4 0 0 1 2.13-1.2l11.5 7.1a1.4 1.4 0 0 1 0 2.4l-11.5 7.1a1.4 1.4 0 0 1-2.13-1.2z"/>
    <path data-icon="pause" d="M5 5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1zm9 0a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1z"/>
    <g fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
      <path data-icon="retry" d="M3 4v6h6M3.3 10a9 9 0 1 1 1.6 7"/>
      <path data-icon="loading" d="M12 3a9 9 0 1 1-9 9"/>
    </g>
  </svg></button>
  <span id="walkthrough-time" class="tv-time" aria-hidden="true">0:00<span> / –:––</span></span>
  <input id="walkthrough-seek" type="range" aria-label="Seek video" min="0" max="0" step="0.01" value="0" disabled>
  <select aria-label="Playback speed" title="Playback speed">
    ${[0.5, 0.75, 1, 1.25, 1.5, 2].map(rate => `<option value="${rate}"${rate === 1 ? " selected" : ""}>${rate}×</option>`).join("")}
  </select>
  <button id="caption-toggle" class="tv-cc" type="button" aria-pressed="true" aria-label="Captions: On" title="Captions: On">
    <svg aria-hidden="true" width="25" height="22" viewBox="0 0 26 22" fill="none">
      <rect x="1.5" y="3" width="23" height="16" rx="3" stroke="var(--player-fg)" stroke-width="1.8"/>
      <path d="M11 8.6a3.1 3.1 0 1 0 0 4.8m9-4.8a3.1 3.1 0 1 0 0 4.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>
    </svg>
  </button>
  <button id="fullscreen-toggle" type="button" aria-pressed="false" aria-label="Fullscreen" title="Fullscreen">
    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path data-icon="expand" d="M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5"/>
      <path data-icon="shrink" d="M3 8h5V3m8 0v5h5M3 16h5v5m8 0v-5h5"/>
    </svg>
  </button>
</div>`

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
  const hosted = process.env.VERCEL === "1" && [videoUrl, posterUrl, captionsUrl].every(url => url.startsWith(storage + "/walkthroughs/"))
  // Same-origin captions allow the browser to stream the MP4 without a
  // cross-origin preflight for Range. Keep the docs route as a separate fallback.
  const delivery = hosted ? `data-fallback="${escapeHtml(new URL(videoUrl).pathname)}"` : 'crossorigin="anonymous"'
  const poster = hosted ? new URL(posterUrl).pathname : posterUrl
  const captions = hosted ? new URL(captionsUrl).pathname : captionsUrl
  const disclosure = disclosureBadge || disclosureLine
    ? `<div id="walkthrough-disclosure" class="tv-walkthrough-disclosure" role="note">
    ${disclosureBadge ? `<strong>${escapeHtml(disclosureBadge)}</strong>` : ""}
    ${disclosureLine && disclosureLine !== disclosureBadge ? `<span>${escapeHtml(disclosureLine)}</span>` : ""}
  </div>` : ""

  return `<article id="walkthrough-embed" class="tv-walkthrough not-content" aria-label="${escapeHtml(title)}">
  ${showHeading ? `<h1>${escapeHtml(title)}</h1>` : ""}
  ${disclosure}
  <div class="tv-walkthrough-player">
    <div id="walkthrough-stage" class="tv-walkthrough-stage" data-aspect-ratio="${aspectRatio}">
      <div class="tv-walkthrough-frame">
        <video id="walkthrough-video" aria-label="${escapeHtml(title)}" controls muted playsinline preload="metadata" ${delivery} poster="${escapeHtml(poster)}" src="${escapeHtml(videoUrl)}" width="${width}" height="${height}">
          <track id="walkthrough-captions" kind="captions" srclang="en" label="English" src="${escapeHtml(captions)}" default>
        </video>
        <button type="button" class="tv-walkthrough-surface" aria-label="Play walkthrough"></button>
      </div>
      <div id="walkthrough-caption-bar" class="tv-walkthrough-caption-bar" role="region" aria-label="Captions" aria-live="polite" data-captions-active="true">
        <span></span>
        <div class="tv-walkthrough-loading">Loading video…</div>
        <div class="tv-walkthrough-error" hidden>Video unavailable. <a href="${escapeHtml(videoUrl)}">Open the MP4 directly</a></div>
      </div>
    </div>
    ${controls}
  </div>
  ${showTranscript && transcriptHtml ? `<details id="walkthrough-transcript" class="tv-walkthrough-transcript">
    <summary id="transcript-heading">
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 5h16M4 10h10M4 15h16M4 20h10"/></svg>
      Transcript
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    ${disclosureLine ? `<p>${escapeHtml(disclosureLine)}</p>` : ""}
    ${transcriptHtml}
  </details>` : ""}
</article>`
}
