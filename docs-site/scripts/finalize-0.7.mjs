// One-time, local edits for the docs PR after publication. Ordinary builds stay offline.
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function finalizeDocs(root, release) {
	if (release?.tag_name !== 'v0.7.0' || release.draft !== false || release.prerelease !== false ||
		!Number.isFinite(Date.parse(release.published_at))) {
		throw new Error('GitHub has not published v0.7.0 as a stable release.');
	}

	const edits = new Map();
	const site = join(root, 'docs-site');
	const config = join(site, 'astro.config.mjs');
	const source = readFileSync(config, 'utf8');
	for (const path of globSync('src/content/docs/**/*.md{,x}', { cwd: site })) {
		const file = join(site, path);
		const text = readFileSync(file, 'utf8');
		const next = text.replace(/^<!-- nightly-0\.7 -->\r?\n(?:\r?\n)?/gm, '');
		if (next.includes('<!-- nightly-0.7 -->')) throw new Error(`Review the 0.7.0 notice in ${path}.`);
		if (text !== next) edits.set(file, next);
	}
	const plugin = source.match(/^\/\/ Begin 0\.7\.0 notices .*?^\/\/ End 0\.7\.0 notices\.\r?\n\r?\n/ms)?.[0];
	if (edits.size || source.includes('remarkNightly')) {
		if (!edits.size || !plugin?.includes('<!-- nightly-0.7 -->') || plugin.match(/<!-- nightly-/g)?.length !== 1) {
			throw new Error('Review the 0.7.0 notices and Astro plugin.');
		}
		const next = source.replace(plugin, '').replace(/, remarkNightly(?=[,\]])/, '');
		if (next.includes('remarkNightly')) throw new Error('Review the Astro plugin registration.');
		edits.set(config, next);
	}

	const current = 'The current stable version, 0.6.6, covers 56 Intune types.';
	for (const [path, before, after] of [
		['README.md', current, 'TenuVault 0.6.6 covered 56 Intune types.'],
		['docs-site/src/content/docs/backups/intune.md', current, 'TenuVault 0.6.6 covered 56 Intune types.'],
		['docs-site/src/content/docs/backups/coverage.md', 'Stable version 0.6.6 covers 69 types.', 'TenuVault 0.6.6 covered 69 types.'],
	]) {
		const file = join(root, path);
		const text = edits.get(file) ?? readFileSync(file, 'utf8');
		if (text.includes(before)) edits.set(file, text.replace(before, after));
		else if (!text.includes(after)) throw new Error(`Review the stable version wording in ${path}.`);
	}

	for (const [file, text] of edits) writeFileSync(file, text);
	return edits.size;
}

if (import.meta.main) {
	const response = await fetch('https://api.github.com/repos/ugurkocde/TenuVault/releases/tags/v0.7.0', {
		redirect: 'error', signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) throw new Error(`Cannot confirm publication of v0.7.0 on GitHub (HTTP ${response.status}).`);
	const changed = finalizeDocs(join(import.meta.dirname, '../..'), await response.json());
	console.log(changed ? `Updated ${changed} files. Build and review the docs before merging.` : 'The 0.7.0 notices are already gone.');
}
