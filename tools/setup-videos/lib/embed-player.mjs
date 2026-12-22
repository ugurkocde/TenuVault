import { readFileSync } from "node:fs"
import {
  escapeHtml, renderWalkthroughEmbed, WALKTHROUGH_EMBED_SCRIPT, WALKTHROUGH_EMBED_STYLES,
} from "../../../docs-site/src/lib/walkthrough-embed.mjs"

export { escapeHtml, formatTranscriptHtml } from "../../../docs-site/src/lib/walkthrough-embed.mjs"

const docsStyles = readFileSync(new URL("../../../docs-site/src/styles/custom.css", import.meta.url), "utf8")

/** @param {Parameters<typeof renderWalkthroughEmbed>[0]} options */
export function buildEmbedHtml(options) {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title)}</title>
<style>
${docsStyles}
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 1.5rem 1rem;
    color: var(--sl-color-text);
    background: var(--sl-color-black);
    font-family: var(--sl-font);
    line-height: var(--sl-line-height);
  }
  .sl-container {
    max-width: var(--sl-content-width);
    margin-inline: auto;
  }
  @layer starlight.core {
    .page > .header, mobile-starlight-toc > nav {
      position: fixed;
      inset-inline: 0;
      top: 0;
      height: 3.5rem;
      z-index: 20;
      background: var(--sl-color-bg-nav);
    }
    mobile-starlight-toc > nav { display: none; }
    @media (max-width: 49.99rem) {
      mobile-starlight-toc > nav { display: block; top: 3.5rem; height: 3rem; }
    }
  }
  .page > .main-frame { padding-block-start: 7rem; }
  .page > .main-frame::after { content: ""; display: block; height: 100vh; }
${WALKTHROUGH_EMBED_STYLES}
</style>
</head>
<body>
<div class="page">
<header class="header">Docs</header>
<mobile-starlight-toc><nav>On this page</nav></mobile-starlight-toc>
<main class="main-frame sl-container sl-markdown-content">
<a href="#walkthrough-stage">Jump to walkthrough</a>
${renderWalkthroughEmbed(options)}
</main>
</div>
<script>${WALKTHROUGH_EMBED_SCRIPT}</script>
</body>
</html>`
}
