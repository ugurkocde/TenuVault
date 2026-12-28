// One-time docs change for a pull request after the stable release. Normal builds stay offline.
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function finalizeDocs(site, release) {
	if (release.tagName !== 'v0.7.0' || release.isDraft !== false || release.isPrerelease !== false || !release.publishedAt) {
		throw new Error('GitHub has not published v0.7.0 as a stable release.');
	}

	const edits = new Map();
	for (const path of globSync('src/content/docs/**/*.md{,x}', { cwd: site })) {
		const file = join(site, path);
		const source = readFileSync(file, 'utf8');
		const next = source.replace(/^<!-- nightly-0\.7 -->\r?\n(?:\r?\n)?/gm, '');
		if (source !== next) edits.set(file, next);
	}

	const config = join(site, 'astro.config.mjs');
	const source = readFileSync(config, 'utf8');
	if (!edits.size && !source.includes('remarkNightly')) return false;

	// Match just the top-level 0.7 function. Leave other plugins and future notices alone.
	const plugin = source.match(/^\/\/ Remove remarkNightly .*\r?\nfunction remarkNightly\(\) \{\r?\n(?:\t.*\r?\n)+\}\r?\n\r?\n/m)?.[0];
	if (edits.size !== 5 || !plugin?.includes('<!-- nightly-0.7 -->') || plugin.match(/<!-- nightly-/g)?.length !== 1) {
		throw new Error('The five notices or Astro plugin changed. Review them before updating the docs.');
	}
	const next = source.replace(plugin, '').replace('remarkPlugins: [remarkFaq, remarkNightly]', 'remarkPlugins: [remarkFaq]');
	if (next.includes('remarkNightly')) throw new Error('Review the Astro plugin registration.');
	edits.set(config, next);
	for (const [file, text] of edits) writeFileSync(file, text);
	return true;
}

if (import.meta.main) {
	const release = JSON.parse(execFileSync('gh', [
		'release', 'view', 'v0.7.0', '--repo', 'ugurkocde/TenuVault',
		'--json', 'tagName,isDraft,isPrerelease,publishedAt',
	], { encoding: 'utf8' }));
	const updated = finalizeDocs(join(import.meta.dirname, '..'), release);
	console.log(updated ? 'Removed the five 0.7.0 notices. Build and review the docs before merging.' : 'The 0.7.0 notices are already gone.');
}
