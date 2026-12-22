export type CaptureMode = "fixture" | "live" | "hybrid"
export type ResultProvenance = "fixture" | "live"
export type ThemeId = "app-charcoal-coral" | "legacy-navy"
export type AspectRatio = "16:9" | "9:16"

export type CanvasSize = { width: number; height: number }
export type Rect = CanvasSize & { x: number; y: number }

export interface ReadyAnchor {
  selector?: string
  role?: { role: string; name?: string }
  text?: string
  forbidSelectors?: string[]
  dismissHover?: boolean
  timeoutMs: number
  stableMs?: number
}

export interface FocusAnchor {
  id: string
  selector?: string
  fallbackRect?: Rect
  padding?: number
  highlight?: boolean
  zoomScale?: number
  crop16x9?: boolean
  crop9x16?: boolean
  /** Minimum focus width in pixels on the 1920px landscape export. */
  minReadableWidth?: number
}

export interface MaskAnchor {
  id: string
  selector: string
  required: boolean
  fill?: string
  padding?: number
  reason: string
  allowMultiple?: boolean
}

export interface ScenarioStep {
  id: string
  caption: string
  chapter?: string
  action: string
  ready: ReadyAnchor
  focus?: FocusAnchor
  masks?: MaskAnchor[]
  resultProvenance: ResultProvenance
  holdSeconds?: number
  stillName?: string
  includeInVertical?: boolean
  verticalHoldSeconds?: number
}

export interface CardSpec {
  eyebrow: string
  title: string
  subtitleLines: string[]
  durationSeconds: number
}

export interface DisclosureSpec {
  badgeText: string
  transcriptLine: string
}

export interface VerticalCutSpec {
  enabled: boolean
  internalOnly?: boolean
  targetSeconds: [number, number]
  stepIds: string[]
  introSeconds?: number
  outroSeconds?: number
}

export interface ScenarioSpec {
  id: string
  slug: string
  title: string
  mode: CaptureMode
  liveRequired?: boolean
  theme: ThemeId
  fixture?: string
  liveAdapter?: string
  sourceAnchors: string[]
  targetSeconds: [number, number]
  disclosure?: DisclosureSpec
  intro: CardSpec
  outro: CardSpec
  steps: ScenarioStep[]
  posterStep: string
  verticalCut?: VerticalCutSpec
  mandatoryMasks?: MaskAnchor[]
  expectedDialogs?: string[]
  /** Exact on-screen phrases the capture guard would refuse but this walkthrough shows on purpose, such as a trial offer. */
  expectedPrompts?: string[]
}

export interface ScenarioRegistryEntry {
  spec: ScenarioSpec
  /** The docs page, with #heading-id to place the video under a section instead of the page title. */
  docsSurface: string
  appRoute?: string
  readOnly?: boolean
  loadFixture?: () => unknown
  runSteps?: (context: unknown) => Promise<void>
}

export interface CapturedMarker {
  type: "ready" | "action" | "click" | "wait" | "focus" | "mask" | "redaction" | "step-start" | "step-end"
  stepId: string
  frame: number
  timeSeconds: number
  readyOk?: boolean
  spinnerCount?: number
  rect?: Rect
  /** Cursor position of a `click` marker, in 1920x1080 source coordinates. */
  point?: { x: number; y: number }
  masks?: ResolvedMask[]
  note?: string
}

export interface ResolvedMask {
  id: string
  selector: string
  required: boolean
  rect: Rect
  fill: string
  reason: string
  verified?: boolean
}

export interface StepCapture {
  stepId: string
  readyFrame: number
  endFrame: number
  readyVerified: boolean
  spinnerCount: number
  focusRect?: Rect
  masks: ResolvedMask[]
  resultProvenance: ResultProvenance
}

export interface AppBuildIdentity {
  packageVersion: string
  gitCommit: string
  gitDirty: boolean
  mainEntrySha256: string
  preloadEntrySha256: string
  rendererIndexSha256: string
  rendererAssetsSha256: string
}

export interface CaptureManifest extends CanvasSize {
  schemaVersion: 1
  scenarioId: string
  mode: CaptureMode
  fps: number
  sourceVideo: string
  sourceSha256: string
  totalFrames: number
  capturedAt: string
  toolVersions: Record<string, string>
  appBuild: AppBuildIdentity
  clockSeed?: string
  markers: CapturedMarker[]
  stepCaptures: StepCapture[]
  domAuditText?: string[]
}

export interface VideoTransform {
  crop?: Rect
  scale?: CanvasSize
  pad?: Rect
}

export interface PinnedFonts {
  family: string
  regularPath: string
  boldPath: string
  regularSha256: string
  boldSha256: string
}

/** Frame ranges are half-open in both the source and the finished edit. */
export type TimelineSegment = {
  startFrame: number
  endFrame: number
  filters: string[]
} & ({
  kind: "intro" | "outro"
} | {
  kind: "step"
  stepId: string
  resultProvenance: ResultProvenance
  sourceStartFrame: number
  sourceEndFrame: number
  holdFrames: number
  transform: VideoTransform
  outputMasks: ResolvedMask[]
})

export interface CueEntry {
  stepId: string
  startFrame: number
  endFrame: number
  text: string
}

export interface ChapterEntry {
  frame: number
  title: string
}

export interface CutBoundary {
  beforeFrame: number
  afterFrame: number
}

export interface EvidenceStill {
  name: string
  frame: number
}

export interface EditTimeline extends CanvasSize {
  schemaVersion: 1
  scenarioId: string
  title: string
  theme: ThemeId
  fps: 30
  aspectRatio: AspectRatio
  sourceSha256: string
  totalFrames: number
  fonts: Omit<PinnedFonts, "regularPath" | "boldPath"> & Partial<Pick<PinnedFonts, "regularPath" | "boldPath">>
  segments: TimelineSegment[]
  cues: CueEntry[]
  chapters: ChapterEntry[]
  posterFrame: number
  cutBoundaries: CutBoundary[]
  evidenceStills: EvidenceStill[]
  disclosure?: DisclosureSpec
}

export interface ExportManifest extends CanvasSize {
  schemaVersion: 1
  scenarioId: string
  aspectRatio: AspectRatio
  sourceSha256: string
  fps: number
  totalFrames: number
  files: string[]
}

export interface VerificationReport {
  ok: boolean
  errors: string[]
  warnings: string[]
  checks?: Record<string, boolean>
  embed?: EmbedMetrics
}

export interface LeakScanOptions {
  denylist?: readonly string[]
  allowedOnMicrosoftDomains?: readonly string[]
}

export interface EmbedViewportMetrics extends CanvasSize {
  stillWidth?: number
  stillHeight?: number
  duration: number
  cueCount: number
  activeCueCount: number
  /** Fewest caption-bar pixels changed by toggling off any verified cue. */
  changedVideoPixels: number
  verifiedCueCount?: number
  playbackVerified?: boolean
  playbackAdvancedSeconds?: number
  cueStillPaths?: string[]
}

export type EmbedMetrics = { desktop: EmbedViewportMetrics | null; mobile: EmbedViewportMetrics | null }

export interface EmbedVerificationReport {
  ok: boolean
  errors: string[]
  warnings: string[]
  metrics: EmbedMetrics
}
