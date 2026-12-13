import manifest from "../data/walkthroughs.json";

export interface Walkthrough {
	id: string;
	title: string;
	docsFile: string;
	aspectRatio: "16:9" | "9:16";
	videoUrl: string;
	posterUrl: string;
	captionsUrl: string;
	transcriptMarkdown: string;
	disclosureBadge?: string;
	disclosureLine?: string;
}

const walkthroughs = (manifest as { walkthroughs: Walkthrough[] }).walkthroughs;

/** The walkthrough published for a docs page, matched by its file path relative to docs-site. */
export function walkthroughFor(filePath: string | undefined): Walkthrough | undefined {
	if (!filePath) return undefined;
	const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^docs-site\//, "");
	return walkthroughs.find((item) => item.docsFile === normalized);
}
