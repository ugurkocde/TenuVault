/**
 * Places each walkthrough that names a docsSection directly under that heading on its page. Walkthroughs
 * without a section render under the page title instead (src/components/PageTitle.astro).
 *
 * Runs after rehypeHeadingIds, so headings carry their ids. A section that no longer exists on the page
 * fails the build, so renaming a heading cannot silently drop its video.
 */
import { fromHtml } from 'hast-util-from-html';
import manifest from '../data/walkthroughs.json' with { type: 'json' };
import { formatTranscriptHtml, renderWalkthroughEmbed } from '../lib/walkthrough-embed.mjs';

const HEADING = /^h[2-6]$/;

/** The docs-site relative path of a content file, as walkthroughs.json records it. */
function docsFileOf(path) {
	const normalized = (path ?? '').replaceAll('\\', '/');
	const index = normalized.lastIndexOf('/src/content/docs/');
	return index === -1 ? undefined : normalized.slice(index + 1);
}

/** The id of a heading element, or of the heading inside a wrapper such as Starlight's heading link div. */
function headingIdOf(node) {
	if (node.type !== 'element') return undefined;
	if (HEADING.test(node.tagName)) return node.properties?.id;
	const inner = node.children?.find((child) => child.type === 'element' && HEADING.test(child.tagName));
	return inner?.properties?.id;
}

function embedFor(walkthrough) {
	const html = renderWalkthroughEmbed({
		title: walkthrough.title,
		videoUrl: walkthrough.videoUrl,
		posterUrl: walkthrough.posterUrl,
		captionsUrl: walkthrough.captionsUrl,
		transcriptHtml: formatTranscriptHtml(walkthrough.transcriptMarkdown, walkthrough.disclosureLine),
		disclosureBadge: walkthrough.disclosureBadge,
		disclosureLine: walkthrough.disclosureLine,
		aspectRatio: walkthrough.aspectRatio,
		showHeading: false,
	});
	const article = fromHtml(html, { fragment: true }).children.find((child) => child.type === 'element');
	return {
		type: 'element',
		tagName: 'div',
		properties: { className: ['section-walkthrough'], dataWalkthrough: walkthrough.id },
		children: [article],
	};
}

export default function rehypeWalkthroughs() {
	return (tree, file) => {
		const docsFile = docsFileOf(file.path ?? file.history?.[0]);
		if (!docsFile) return;
		const pending = new Map(
			manifest.walkthroughs.filter((item) => item.docsFile === docsFile && item.docsSection).map((item) => [item.docsSection, item]),
		);
		if (!pending.size) return;
		const walk = (node) => {
			if (!node.children) return;
			for (let index = 0; index < node.children.length; index++) {
				const child = node.children[index];
				const id = headingIdOf(child);
				if (id && pending.has(id)) {
					node.children.splice(index + 1, 0, embedFor(pending.get(id)));
					pending.delete(id);
					index++;
				} else {
					walk(child);
				}
			}
		};
		walk(tree);
		if (pending.size) {
			const missing = [...pending.values()].map((item) => `${item.id} (#${item.docsSection})`).join(', ');
			throw new Error(`${docsFile} has no heading for walkthrough ${missing}. Update it in walkthroughs.json.`);
		}
	};
}
