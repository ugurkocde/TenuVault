// One static social card per docs page, served at /og/<page id>.png.
import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection, type CollectionEntry } from 'astro:content';
import { renderOgCard } from '../../lib/og-card';

export const getStaticPaths = (async () => {
	const pages = await getCollection('docs', (page) => page.id !== '404');
	return pages.map((page) => ({ params: { slug: page.id }, props: { page } }));
}) satisfies GetStaticPaths;

export const GET: APIRoute<{ page: CollectionEntry<'docs'> }> = async ({ props }) => {
	const png = await renderOgCard(props.page.data.title, props.page.data.description);
	return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
};
