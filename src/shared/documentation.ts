/** Only counts, capture facts and coverage cross the desktop bridge. */
export type DocumentFormat = "pdf" | "docx"
export interface DocumentItem {
  id: string
  name: string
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
  folder: string
  label: string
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
export interface DocumentationBridge {
  preview: (request: DocumentRequest, job: string) => Promise<DocumentPreview>
  evidence: (request: EvidenceRequest, job: string) => Promise<DocumentPreview>
  evidenceBatch: (requests: EvidenceRequest[], job: string) => Promise<DocumentPreview[]>
  save: (handle: string, format: DocumentFormat | "zip", acknowledged: boolean) => Promise<{ saved: boolean; digest?: string }>
  cancel: (jobOrHandle: string) => Promise<void>
  schedule: (tenantId: string) => Promise<DocumentSchedule>
  configure: (tenantId: string, rule: DocumentRule) => Promise<DocumentSchedule>
  retry: (tenantId: string) => Promise<DocumentSchedule>
}
