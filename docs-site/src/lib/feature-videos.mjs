import manifest from '../data/feature-videos.json' with { type: 'json' };
import {
	formatTranscriptHtml,
	renderWalkthroughEmbed,
	WALKTHROUGH_EMBED_SCRIPT,
	WALKTHROUGH_EMBED_STYLES,
} from './walkthrough-embed.mjs';

function isHttpsUrl(value) {
	return typeof value === 'string' && URL.canParse(value) && new URL(value).protocol === 'https:';
}

export function resolveFeatureVideo(id, aspect = '16:9') {
	const entry = manifest.videos[id]?.[aspect];
	if (['mp4', 'poster', 'vtt'].every((kind) => isHttpsUrl(entry?.assets?.[kind]?.url))) return entry;
}

export function renderFeatureVideo(entry) {
	const { assets, title, disclosureBadge, disclosureLine, transcriptMarkdown } = entry;
	const markup = renderWalkthroughEmbed({
		title,
		videoUrl: assets.mp4.url,
		webmUrl: isHttpsUrl(assets.webm?.url) ? assets.webm.url : undefined,
		posterUrl: assets.poster.url,
		captionsUrl: assets.vtt.url,
		crossOrigin: 'anonymous',
		disclosureBadge,
		disclosureLine,
		transcriptHtml: formatTranscriptHtml(transcriptMarkdown, disclosureLine),
		showHeading: false,
	});
	return `<style>${WALKTHROUGH_EMBED_STYLES}</style>\n${markup}\n<script>${WALKTHROUGH_EMBED_SCRIPT}</script>`;
}
