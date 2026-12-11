export interface FeatureVideoAsset {
	url: string
	sha256: string
	bytes: number
}

export interface FeatureVideoEntry {
	title: string
	slug: string
	publishedAt: string
	bundleSha256: string
	disclosureBadge?: string
	disclosureLine?: string
	transcriptMarkdown: string
	assets: Record<'mp4' | 'poster' | 'vtt', FeatureVideoAsset> &
		Partial<Record<'webm' | 'srt' | 'chapters', FeatureVideoAsset>>
}

export function resolveFeatureVideo(id: string, aspect?: '16:9' | '9:16'): FeatureVideoEntry | undefined
export function renderFeatureVideo(entry: FeatureVideoEntry): string
