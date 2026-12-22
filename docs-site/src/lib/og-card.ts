// Per-page social cards (1200x630 PNG) built at build time from each page's own title and
// description. Same look as public/og-image.png: warm off-white, near-black headline, the
// TenuVault mark and the yellow and terracotta panels, without the product screenshot so long
// titles keep room to stay readable in a feed.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import satori from 'satori';
import sharp from 'sharp';

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;
export const OG_FALLBACK = 'https://docs.tenuvault.com/og-image.png';

export const ogImagePath = (id: string) => `/og/${id}.png`;

const require = createRequire(import.meta.url);
const fontFile = (weight: number) => require.resolve(`@fontsource/geist/files/geist-latin-${weight}-normal.woff`);

let fonts: Promise<{ name: string; data: Buffer; weight: 400 | 500; style: 'normal' }[]> | undefined;
const loadFonts = () =>
	(fonts ??= Promise.all(
		([400, 500] as const).map(async (weight) => ({
			name: 'Geist',
			data: await readFile(fontFile(weight)),
			weight,
			style: 'normal' as const,
		})),
	));

// The mark from src/assets/logo-light.svg, inlined so satori can draw it as an image.
const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="178 178 668 668" width="668" height="668"><g fill="#2B2927" fill-rule="evenodd"><path d="M212 512a300 300 0 1 0 600 0a300 300 0 1 0 -600 0ZM274 512a238 238 0 1 0 476 0a238 238 0 1 0 -476 0Z"/><rect x="178" y="392" width="70" height="70" rx="18"/><rect x="178" y="562" width="70" height="70" rx="18"/><path opacity="0.14" d="M300 512a212 212 0 1 0 424 0a212 212 0 1 0 -424 0ZM316 512a196 196 0 1 0 392 0a196 196 0 1 0 -392 0Z"/></g><g fill="#E4674B"><g><rect x="490" y="362" width="44" height="90"/><circle cx="512" cy="362" r="36"/></g><g transform="rotate(120 512 512)"><rect x="490" y="362" width="44" height="90"/><circle cx="512" cy="362" r="36"/></g><g transform="rotate(240 512 512)"><rect x="490" y="362" width="44" height="90"/><circle cx="512" cy="362" r="36"/></g><path fill-rule="evenodd" d="M434 512a78 78 0 1 0 156 0a78 78 0 1 0 -156 0ZM486 512a26 26 0 1 0 52 0a26 26 0 1 0 -52 0Z"/></g></svg>`;
const MARK_URI = `data:image/svg+xml;base64,${Buffer.from(MARK).toString('base64')}`;

// A short line from the page's own description: the first sentence, or when that is long, its
// first clause, so the card never ends mid-thought.
export function benefitLine(description: string | undefined, max = 100): string {
	if (!description) return '';
	const text = description.replace(/\s+/g, ' ').trim();
	const first = text.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? text;
	if (first.length <= max) return first;
	const clause = first.match(/^(.{20,}?)[,:;]\s/)?.[1];
	if (clause && clause.length <= max) return clause;
	const cut = first.slice(0, max - 1);
	return `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

// Long titles step down so they stay within three lines.
const headlineSize = (title: string) => (title.length <= 28 ? 84 : title.length <= 44 ? 74 : 64);

type Node = { type: string; props: Record<string, unknown> };
const h = (type: string, style: Record<string, unknown>, children?: unknown, extra: Record<string, unknown> = {}): Node => ({
	type,
	props: { style, children, ...extra },
});

export async function renderOgCard(title: string, description: string | undefined): Promise<Buffer> {
	const benefit = benefitLine(description);
	const tree = h(
		'div',
		{
			width: OG_WIDTH,
			height: OG_HEIGHT,
			display: 'flex',
			position: 'relative',
			backgroundColor: '#fdfcfb',
			fontFamily: 'Geist',
			color: '#1c1a19',
		},
		[
			// Layered panels from the original card, reduced to an edge on the right.
			h('div', { position: 'absolute', right: -120, top: 70, width: 300, height: 520, borderRadius: 36, backgroundColor: '#ecc35c', transform: 'rotate(-6deg)' }),
			h('div', { position: 'absolute', right: -140, top: 96, width: 300, height: 500, borderRadius: 36, backgroundColor: '#e39a82', transform: 'rotate(-3deg)' }),
			h('div', { position: 'absolute', right: -150, top: 110, width: 300, height: 480, borderRadius: 36, backgroundColor: '#c0563b' }),
			h(
				'div',
				{ display: 'flex', flexDirection: 'column', width: 900, alignSelf: 'stretch', padding: '60px 0 64px 66px' },
				[
					h('div', { display: 'flex', alignItems: 'center' }, [
						h(
							'div',
							{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 52, height: 52, borderRadius: 14, backgroundColor: '#f1eeea', border: '1px solid #e4dfd9' },
							h('img', { width: 36, height: 36 }, undefined, { src: MARK_URI, width: 36, height: 36 }),
						),
						h('div', { marginLeft: 18, fontSize: 30, fontWeight: 500, letterSpacing: '-0.6px' }, 'TenuVault'),
						h('div', { marginLeft: 12, fontSize: 30, fontWeight: 400, color: '#78716c', letterSpacing: '-0.6px' }, 'Docs'),
					]),
					h(
						'div',
						{ display: 'flex', flexDirection: 'column', flexGrow: 1, justifyContent: 'center' },
						[
							h('div', { display: 'flex', fontSize: headlineSize(title), fontWeight: 500, lineHeight: 1.05, letterSpacing: `${-0.03 * headlineSize(title)}px`, textWrap: 'balance' }, title),
							...(benefit
								? [h('div', { display: 'flex', marginTop: 30, fontSize: 32, fontWeight: 400, lineHeight: 1.35, color: '#57534e', letterSpacing: '-0.3px' }, benefit)]
								: []),
						],
					),
					h('div', { display: 'flex', fontSize: 24, color: '#c0563b', fontWeight: 500, letterSpacing: '-0.24px' }, 'docs.tenuvault.com'),
				],
			),
		],
	);
	const svg = await satori(tree as never, { width: OG_WIDTH, height: OG_HEIGHT, fonts: await loadFonts() });
	return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}
