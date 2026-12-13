export function escapeHtml(value: string): string
export function formatTranscriptHtml(transcriptMarkdown: string, disclosureLine?: string): string
export const WALKTHROUGH_EMBED_STYLES: string
export const WALKTHROUGH_EMBED_SCRIPT: string

export interface WalkthroughEmbedOptions {
  title: string
  videoUrl: string
  posterUrl: string
  captionsUrl: string
  transcriptHtml?: string
  disclosureLine?: string
  disclosureBadge?: string
  showHeading?: boolean
  /** Defaults to true. The docs pages turn it off. */
  showTranscript?: boolean
  aspectRatio?: "16:9" | "9:16"
}

export function renderWalkthroughEmbed(options: WalkthroughEmbedOptions): string
