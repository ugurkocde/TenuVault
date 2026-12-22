import manifest from "../data/walkthroughs.json";

export interface Walkthrough {
	id: string;
	title: string;
	docsFile: string;
	/** Heading id the video sits under. Without it the video sits under the page title. */
	docsSection?: string;
	aspectRatio: "16:9" | "9:16";
	videoUrl: string;
	posterUrl: string;
	captionsUrl: string;
	transcriptMarkdown: string;
	disclosureBadge?: string;
	disclosureLine?: string;
}

const walkthroughs = (manifest as { walkthroughs: Walkthrough[] }).walkthroughs;

function walkthroughsFor(filePath: string | undefined): Walkthrough[] {
	if (!filePath) return [];
	const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^docs-site\//, "");
	return walkthroughs.filter((item) => item.docsFile === normalized);
}

/** The walkthrough under a docs page's title, matched by its file path relative to docs-site. */
export function walkthroughFor(filePath: string | undefined): Walkthrough | undefined {
	return walkthroughsFor(filePath).find((item) => !item.docsSection);
}

/** Whether the page has walkthroughs under section headings, placed by src/plugins/rehype-walkthroughs.mjs. */
export function hasSectionWalkthroughs(filePath: string | undefined): boolean {
	return walkthroughsFor(filePath).some((item) => item.docsSection);
}
