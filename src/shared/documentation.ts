/** Only display names, counts and coverage cross the bridge. Configuration values stay in main. */
export type DocumentFormat = "pdf" | "docx"
export interface DocumentItem {
  id: string
  name: string
  /** Count of configured top-level properties omitted from a live export. */
  omitted?: number
  fields: Array<{
    label: string
    value: string
    /** A disclosure about the export, never a configuration change. */
    coverage?: true
    /** A null or empty inventory field can also be omitted by Graph. */
    empty?: true
    /** Base property label shared by a collection count and a captured null. */
    countOf?: string
    /** Stable identity when the value includes a resolved name. */
    referenceId?: string
    /** Within this item, parent indexes reconstruct the definition path and group instances. */
    setting?: { definitionId: string; parent?: number }
  }>
  assignments: string[]
  /** Parallel comparison keys for projected assignments. Never rendered. */
  assignmentKeys?: string[]
}
export interface DocumentSection {
  projected?: true
  folder: string
  label: string
  /** The live query or inventory intentionally covers only selected fields. */
  selectedFieldsOnly?: true
  status: "complete" | "partial" | "unavailable" | "excluded"
  warnings: string[]
  items: DocumentItem[]
  observations?: { count: number; first: string | null; latest: string | null; ageHours: number | null }
}
export interface TenantDocument {
  tenantId: string
  tenantName: string
  backupId: string
  capturedAt: string
  generatedAt: string
  version: string
  catalogHash?: string
  unverified?: boolean
  warnings: string[]
  sections: DocumentSection[]
}
export interface DocumentStorage {
  tenantId: string
  tenantName: string
  storageAccountName: string
  read: (path: string) => Promise<Response>
  list: (backupId: string) => Promise<string[]>
  signal: AbortSignal
}
export interface DocumentSource {
  id: string
  capturedAt: string
  status: string
  scheduled: boolean
  runId?: string
}
export interface DocumentRequest {
  tenantId: string
  backupId: string
  folders?: string[]
  compareTo?: string
}
export interface EvidenceRequest {
  tenantId: string
  start: string
  end: string
  frameworks: string[]
  includeActors: boolean
}
export interface DocumentPreview {
  handle: string
  capturedAt: string
  backupId: string
  warnings: string[]
  sections: Array<Omit<DocumentSection, "items"> & { count: number }>
  partial: boolean
}
export interface DocumentRule {
  enabled: boolean
  format: DocumentFormat
  folders?: string[]
  keep: number
  cadence: "each" | "weekly" | "monthly"
}
export interface DocumentSchedule extends DocumentRule {
  warnings?: string[]
  destination?: string
  last?: { at: string; outcome: "saved" | "failed" | "skipped"; message: string }
}
export type Workload = "intune" | "entra"
export interface LiveDocument {
  tenantId: string
  tenantName: string
  collectedAt: string
  generatedAt: string
  sections: Array<DocumentSection & { workload: Workload }>
}
export interface LivePreview {
  handle: string
  collectedAt: string
  sections: Array<{
    workload: Workload
    label: string
    selectedFieldsOnly?: true
    status: DocumentSection["status"]
    warnings: string[]
    items: Array<{ index: number; name: string; settings: number; assignments: number; omitted?: number }>
  }>
}
export interface LiveProgress {
  job: string
  workload: Workload
  label: string
  completed: number
  total: number
  processed?: number
  itemsTotal?: number
}
export interface LiveExportProgress {
  job: string
  phase: "destination" | "preparing" | "rendering" | "saving"
  completed: number
  total: number
}
export type DocumentationProgressEvent = LiveProgress | LiveExportProgress | { job: string; phase: "handoff" }
export type SavedFileAction = "open" | "send" | "reveal"
export type SavedFileResult = "ok" | "revealed" | "draftUnconfirmed" | "openUnconfirmed" | "unavailable" | "failed" | "cancelled"
export interface DocumentationBridge {
  collect: (tenantId: string, workloads: Workload[], job: string) => Promise<LivePreview>
  searchSettings: (handle: string, query: string) => Promise<number[]>
  onProgress: (listener: (value: DocumentationProgressEvent) => void) => () => void
  exportLive: (handle: string, indexes: number[], format: DocumentFormat, job: string) => Promise<{ saved: boolean }>
  savedFile: (handle: string, job: string, action: SavedFileAction) => Promise<SavedFileResult>
  preview: (request: DocumentRequest, job: string) => Promise<DocumentPreview>
  evidence: (request: EvidenceRequest, job: string) => Promise<DocumentPreview>
  evidenceBatch: (requests: EvidenceRequest[], job: string) => Promise<DocumentPreview[]>
  save: (handle: string, format: DocumentFormat | "zip", acknowledged: boolean) => Promise<{ saved: boolean; digest?: string }>
  cancel: (jobOrHandle: string) => Promise<void>
  schedule: (tenantId: string) => Promise<DocumentSchedule>
  configure: (tenantId: string, rule: DocumentRule) => Promise<DocumentSchedule>
  retry: (tenantId: string) => Promise<DocumentSchedule>
}
