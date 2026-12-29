// @ts-check
import { existsSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';
import starlightLlmsTxt from 'starlight-llms-txt';
import { rehypeHeadingIds } from '@astrojs/markdown-remark';
import rehypeTableWrap from './src/plugins/rehype-table-wrap.mjs';
import rehypeWalkthroughs from './src/plugins/rehype-walkthroughs.mjs';
import remarkFaq from './src/plugins/remark-faq.mjs';

// Keep the Windows guide publishable before its optional captures arrive.
function remarkSharedAdministration() {
	return (tree) => {
		for (const [index, node] of tree.children.entries()) {
			if (node.type !== 'html') continue;
			const marker = node.value.trim();
			if (marker === '<!-- nightly-roles -->') {
				tree.children[index] = { type: 'paragraph', children: [{ type: 'text', value: 'Windows service roles are in nightly builds for the release after 0.7.0.' }] };
			}
			const shot = /^<!-- shared-shot ([a-z]+): (.+) -->$/.exec(marker);
			if (!shot) continue;
			const url = `/images/shared-administration/${shot[1]}-light.png`;
			if (existsSync(new URL('./public' + url, import.meta.url))) {
				tree.children[index] = { type: 'paragraph', children: [{ type: 'image', url, alt: shot[2] }] };
			}
		}
	};
}

// Remove remarkNightly from remarkPlugins when 0.7.0 is stable. The markers then render as comments.
function remarkNightly() {
	return (tree) => {
		for (const [index, node] of tree.children.entries()) {
			if (node.type !== 'html' || node.value.trim() !== '<!-- nightly-0.7 -->') continue;
			tree.children[index] = {
				type: 'paragraph',
				children: [{ type: 'text', value: 'Available in TenuVault 0.7.0. Until 0.7.0 is released as stable, it is in nightly builds only.' }],
			};
		}
	};
}

export default defineConfig({
	site: 'https://docs.tenuvault.com',
	trailingSlash: 'always',
	// Vercel redirects / in vercel.json; this keeps local preview and other hosts in sync.
	redirects: { '/': '/getting-started/', '/sync': '/copy-to-tenants/', '/app-backup': '/apps/app-backup/' },
	markdown: {
		remarkPlugins: [remarkFaq, remarkNightly, remarkSharedAdministration],
		// Heading ids first, so section walkthroughs can find their heading.
		rehypePlugins: [rehypeHeadingIds, rehypeTableWrap, rehypeWalkthroughs],
	},
	integrations: [
		starlight({
			title: 'TenuVault Docs',
			description: 'Back up Entra ID and Intune configuration, restore supported policies and detect drift on your machine.',
			logo: {
				light: './src/assets/logo-light.svg',
				dark: './src/assets/logo-dark.svg',
				alt: 'TenuVault',
			},
			favicon: '/favicon.svg',
			head: [
				{ tag: 'link', attrs: { rel: 'icon', href: '/favicon.ico', sizes: '32x32' } },
				{ tag: 'link', attrs: { rel: 'icon', type: 'image/png', href: '/favicon-32.png', sizes: '32x32' } },
				{ tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' } },
				{ tag: 'meta', attrs: { name: 'theme-color', content: '#fdfcfb', media: '(prefers-color-scheme: light)' } },
				{ tag: 'meta', attrs: { name: 'theme-color', content: '#111010', media: '(prefers-color-scheme: dark)' } },
				// og:image, twitter:image, twitter:title and twitter:description are set per page in
				// src/components/Head.astro, pointing at the card from src/pages/og/[...slug].png.ts.
				{ tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
				// Plausible, served through the first-party paths rewritten in vercel.json so ad blockers
				// that block plausible.io do not drop docs visits. The site specific script for tenuvault.com
				// (subdomains share it) reads the event endpoint from init, so the snippet is two tags.
				{ tag: 'script', attrs: { async: true, src: '/vault/js/script.js' } },
				{
					tag: 'script',
					content:
						'window.plausible=window.plausible||function(){(plausible.q=plausible.q||[]).push(arguments)},plausible.init=plausible.init||function(i){plausible.o=i||{}};plausible.init({endpoint:"/vault/api/event"})',
				},
			],
			customCss: ['@fontsource-variable/geist', '@fontsource-variable/geist-mono', './src/styles/custom.css'],
			expressiveCode: {
				// Warm, low contrast syntax themes; frames are plain rounded fills with no terminal chrome.
				themes: ['vitesse-dark', 'vitesse-light'],
				defaultProps: { frame: 'code' },
				styleOverrides: {
					borderRadius: '1rem',
					borderWidth: '0px',
					codeBackground: 'var(--tv-code-bg)',
					codeFontFamily: 'var(--__sl-font-mono)',
					codeFontSize: '0.8125rem',
					codeLineHeight: '1.7',
					codePaddingBlock: '1rem',
					codePaddingInline: '1.25rem',
					uiFontFamily: 'var(--__sl-font)',
					frames: {
						frameBoxShadowCssValue: 'none',
						editorBackground: 'var(--tv-code-bg)',
						editorTabBarBackground: 'var(--tv-code-bar)',
						editorActiveTabBackground: 'var(--tv-code-bg)',
						editorActiveTabIndicatorTopColor: 'transparent',
						editorActiveTabIndicatorBottomColor: 'transparent',
						editorTabBarBorderBottomColor: 'transparent',
						terminalBackground: 'var(--tv-code-bg)',
						terminalTitlebarBackground: 'var(--tv-code-bar)',
						terminalTitlebarBorderBottomColor: 'transparent',
						inlineButtonBackground: 'var(--sl-color-gray-4)',
						tooltipSuccessBackground: 'var(--sl-color-white)',
						tooltipSuccessForeground: 'var(--sl-color-black)',
					},
				},
			},
			social: [
				{ icon: 'github', label: 'GitHub', href: 'https://github.com/ugurkocde/TenuVault' },
			],
			components: {
				Head: './src/components/Head.astro',
				SocialIcons: './src/components/HeaderLinks.astro',
				PageTitle: './src/components/PageTitle.astro',
				SiteTitle: './src/components/SiteTitle.astro',
			},
			lastUpdated: true,
			plugins: [
				starlightLinksValidator(),
				starlightLlmsTxt({
					projectName: 'TenuVault',
					description:
						'TenuVault is a desktop app for Windows and macOS that backs up and restores Microsoft Intune configuration through Microsoft Graph using the admin\'s own delegated sign-in.',
					details: [
						'Key facts:',
						'',
						'- Product: TenuVault Desktop. Features: Entra ID and Intune configuration backup, supported restore, drift detection between backups, and Intune policy deployment and framework comparisons.',
						'- History: the first versions of TenuVault were a free PowerShell script and a hosted web portal. TenuVault Desktop, released in October 2026, is the current product for new users; the web portal remains available for existing users. TenuVault TUI, an earlier terminal app, is no longer developed; TenuVault Desktop is a graphical app, not a command-line tool. This documentation covers TenuVault Desktop only.',
						'- Sign-in: delegated sign-in with the admin\'s own account through an app registration in the customer\'s tenant (a public client with no secret). MFA and Conditional Access apply, and changes are attributed to the admin in the Intune and Entra audit logs.',
						'- Storage: backups are kept on the device (a local folder or a network share) on every plan, or in the customer\'s own Azure storage account on Pro and Enterprise. Backups are never sent to a TenuVault server.',
						'- Local MCP is optional on Pro, Pro trial and Enterprise. It starts read-only for selected tenants. Clients using cloud models send tool results outside the Microsoft tenant to their AI providers.',
						'- Encryption: backups on the device are encrypted with AES-256-GCM, with a key protected by Windows DPAPI or the macOS Keychain; a recovery key lets them be read on another device. Backups in Azure are stored as plain JSON, protected by Azure encryption at rest and the customer\'s Azure role assignments, so every admin with access shares the same backups.',
						'- Plans: Community is free for one tenant and needs no license key (manual and weekly scheduled backups, backup history up to 30 days, restore one item as a copy). Pro covers 2 tenants and adds daily schedules, Azure storage, history from 7 to 365 days or forever, bulk restore, replace in place and assignment restore. Enterprise adds the cross-tenant dashboard and actions across several tenants. New Enterprise subscriptions cover up to three tenants, and you can add more. See [Plans and features](https://docs.tenuvault.com/licensing/). Every newly connected tenant starts a 14 day Pro trial automatically, with no card and no email, and the trial can be extended once; each tenant can be active on up to 5 installations.',
						'- Product overview: [Intune backup with TenuVault](https://www.tenuvault.com/intune-backup). Plans and prices: [TenuVault pricing](https://www.tenuvault.com/pricing).',
						"- Comparisons with doing it by hand or with Microsoft's built-in features, including when TenuVault is not needed: [Manual or automated: Intune comparisons](https://www.tenuvault.com/compare).",
					].join('\n'),
				}),
			],
			// Mirrors docs/gitbook/SUMMARY.md.
			sidebar: [
				{
					label: 'Get started',
					items: [
						{ label: 'Overview', slug: 'getting-started' },
						{ label: 'Requirements', slug: 'getting-started/requirements' },
						{ label: 'Install and update TenuVault', slug: 'getting-started/install' },
						{ label: 'Start TenuVault for the first time', slug: 'getting-started/first-launch' },
						{ label: 'Create the app registration', slug: 'getting-started/app-registration' },
						{ label: 'Sign in to your tenant', slug: 'getting-started/connect-tenant' },
						{ label: 'Choose where backups are stored', slug: 'getting-started/choose-storage' },
						{ label: 'Create a storage account', slug: 'getting-started/create-storage-account' },
						{ label: 'Run your first backup', slug: 'getting-started/first-backup' },
						{ label: 'Work with other admins in one tenant', slug: 'getting-started/multiple-admins' },
						{ label: 'App sign-in without an administrator session', slug: 'getting-started/app-sign-in' },
					],
				},
				{
					label: 'Security',
					items: [
						{ label: 'Overview', slug: 'security' },
						{ label: 'App registration and delegated permissions', slug: 'security/permissions' },
						{ label: 'Network connections and data flows', slug: 'security/data-flows' },
						{ label: 'Encryption and recovery key', slug: 'security/encryption' },
						{ label: 'Conditional Access and TenuVault', slug: 'security/conditional-access' },
					],
				},
				{
					label: 'Use TenuVault',
					items: [
						{ label: 'Manage tenants', slug: 'tenants' },
						{
							label: 'Run a backup',
							collapsed: true,
							items: [
								{ label: 'Overview', slug: 'backups' },
								{ label: 'What gets backed up', slug: 'backups/coverage' },
								{ label: 'Intune admin center coverage', slug: 'backups/admin-center-coverage' },
								{ label: 'Schedule backups', slug: 'backups/schedules' },
								{ label: 'Cloud backups in Azure', slug: 'backups/cloud' },
								{ label: 'Backup storage and retention', slug: 'backups/storage' },
								{ label: 'App Backup (free)', slug: 'apps/app-backup' },
								{ label: 'Backup Reader for scheduled backups', slug: 'backups/backup-reader' },
								{
									label: 'Entra ID',
									items: [
										{ label: 'Entra ID configuration backups', slug: 'backups/entra' },
										{ label: 'Conditional Access backups', slug: 'backups/conditional-access' },
									],
								},
								{ label: 'Intune configuration backups', slug: 'backups/intune' },
								{ label: 'Compare backups', slug: 'backups/compare' },
							],
						},
						{
							label: 'Restore policies',
							collapsed: true,
							items: [
								{ label: 'Overview', slug: 'restore' },
								{ label: 'Restore modes and assignments', slug: 'restore/modes' },
								{ label: 'Restore to another tenant', slug: 'restore/cross-tenant' },
								{ label: 'What cannot be restored', slug: 'restore/limitations' },
								{ label: 'Entra ID', slug: 'restore/identity' },
								{ label: 'Intune', slug: 'restore/intune' },
								{ label: 'Multi Admin Approval', slug: 'restore/multi-admin-approval' },
								{ label: 'Disaster recovery', slug: 'restore/disaster-recovery' },
								{ label: 'Run a recovery drill', slug: 'restore/recovery-drill' },
							],
						},
						{ label: 'Drift detection', slug: 'drift' },
						{ label: 'Documentation', slug: 'tenant-documentation' },
						{ label: 'Reports', slug: 'reports' },
						{ label: 'Audit trail', slug: 'audit-log' },
						{
							label: 'Local MCP',
							collapsed: true,
							items: [
								{ label: 'Connect an AI client', slug: 'mcp' },
								{ label: 'Clients and troubleshooting', slug: 'mcp/clients' },
							],
						},
						{ label: 'Governance', slug: 'governance' },
						{ label: 'Changes', slug: 'changes' },
						{ label: 'Copy to Tenants', slug: 'copy-to-tenants' },
						{ label: 'Operations', slug: 'operations' },
						{ label: 'Alerts', slug: 'notifications' },
						{ label: 'Send alerts to a SIEM', slug: 'siem-webhooks' },
						{ label: 'OpenIntuneBaseline', slug: 'baselines/quick-start' },
						{ label: 'Settings Explorer', slug: 'baselines/settings-explorer' },
						{ label: 'My baselines', slug: 'baselines/custom-baselines' },
						{ label: 'Framework coverage', slug: 'baselines/frameworks' },
						{ label: 'CIS Benchmarks', slug: 'baselines/cis-benchmarks' },
					],
				},
				{
					label: 'Administration',
					items: [
						{
							label: 'Plans and features',
							collapsed: true,
							items: [
								{ label: 'Overview', slug: 'licensing' },
								{ label: 'Activate and manage your license', slug: 'licensing/manage' },
							],
						},
						{ label: 'Settings reference', slug: 'settings' },
						{ label: 'Deploy TenuVault in your organization', slug: 'deploy' },
					],
				},
				{
					label: 'Help',
					items: [
						{ label: 'Troubleshooting', slug: 'troubleshooting' },
					],
				},
			],
		}),
	],
});
