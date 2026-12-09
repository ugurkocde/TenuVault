/** @param {string} value */
export function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

/**
 * @param {{ title: string, videoUrl: string, posterUrl: string, captionsUrl: string,
 *   transcriptHtml: string, disclosureLine?: string }} options
 */
export function buildEmbedHtml({ title, videoUrl, posterUrl, captionsUrl, transcriptHtml, disclosureLine }) {
  const heading = escapeHtml(title)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title>
<style>
  :root {
    --tv-ink: #161514;
    --tv-clay: #bb543a;
    --accent: #E4674B;
    color: var(--tv-ink);
    background: #F7F5F2;
    font: 1rem/1.6 "DejaVu Sans", system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 1.5rem 1rem; }
  article { max-width: 48rem; margin-inline: auto; overflow-wrap: anywhere; }
  h1 { margin: 0 0 1rem; font-size: clamp(1.5rem, 3.5vw, 2.5rem); line-height: 1.2; }
  video { display: block; width: 100%; height: auto; aspect-ratio: 16 / 9; background: var(--tv-ink); border-radius: .625rem; }
  video::cue { background-color: rgba(22, 21, 20, .9); color: #F7F5F2; font-size: clamp(.875rem, 2vw, 1.25rem); }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; margin-block: .75rem; }
  button { min-height: 2.5rem; border: 0; border-radius: 2rem; padding: .3rem 1rem; background: var(--tv-ink); color: white; font: inherit; cursor: pointer; }
  button[aria-pressed="true"] { background: var(--tv-clay); }
  button:focus-visible { outline: 2px solid var(--tv-ink); outline-offset: 3px; }
  #walkthrough-transcript { margin-top: 1.25rem; padding: .75rem 1rem; border-inline-start: .25rem solid var(--accent); background: #fff; }
  h2 { margin: 0; font-size: 1.125rem; }
  p { margin: .5rem 0; }
  @media (max-width: 480px) { body { padding-block: 1rem; } }
</style>
</head>
<body>
<article id="walkthrough-embed">
  <h1>${heading}</h1>
  <video id="walkthrough-video" muted playsinline preload="auto" poster="${escapeHtml(posterUrl)}" width="1920" height="1080">
    <source src="${escapeHtml(videoUrl)}" type="video/mp4">
    <track id="walkthrough-captions" kind="captions" srclang="en" label="English" src="${escapeHtml(captionsUrl)}" default>
  </video>
  <div class="controls">
    <button id="playback-toggle" type="button">Play video</button>
    <button id="caption-toggle" type="button" aria-pressed="true">Captions: On</button>
  </div>
  <section id="walkthrough-transcript" aria-labelledby="transcript-heading">
    <h2 id="transcript-heading">Transcript</h2>
    ${disclosureLine ? `<p class="disclosure">${escapeHtml(disclosureLine)}</p>` : ""}
    ${transcriptHtml}
  </section>
</article>
<script>
  const video = document.getElementById("walkthrough-video");
  const button = document.getElementById("caption-toggle");
  function setCaptions(enabled) {
    video.textTracks[0].mode = enabled ? "showing" : "hidden";
    button.setAttribute("aria-pressed", String(enabled));
    button.textContent = enabled ? "Captions: On" : "Captions: Off";
  }
  setCaptions(true);
  button.addEventListener("click", () => setCaptions(button.getAttribute("aria-pressed") !== "true"));
  const playback = document.getElementById("playback-toggle");
  playback.addEventListener("click", () => video.paused ? video.play() : video.pause());
  video.addEventListener("play", () => { playback.textContent = "Pause video"; });
  video.addEventListener("pause", () => { playback.textContent = "Play video"; });
</script>
</body>
</html>`
}
