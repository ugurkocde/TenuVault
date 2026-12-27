export interface KnownGap {
  id: string
  source: "desktop" | "windows-service" | "service" | "cloud" | "device" | "queue"
  count: number | null
  noticed: string
  range: { first: string; last: string } | null
  accepted?: { by: string; at: string }
}
interface QueueFacts {
  confirmed: string | null
  waiting: number | null
  readable: boolean
}
export interface AuditCoverage {
  desktopWaiting: number | null
  service?: QueueFacts & { firstSeen: string | null; connected: boolean; newestEntry: string | null; lastCopy?: string | null }
  cloud?: QueueFacts & { linked: boolean }
  knownGaps: KnownGap[]
  unassignedExcluded: number
  incompleteDetails: number
  unreadableFiles: number
  notice: string
}

export function auditActions({ service, cloud, knownGaps }: AuditCoverage) {
  const actions: ("recover" | "copy" | "cloud" | "accept")[] = []
  if (service?.connected && service.readable) {
    if (service.waiting) actions.push("recover")
    else if (service.lastCopy === null || (service.lastCopy && service.newestEntry && Date.parse(service.newestEntry) > Date.parse(service.lastCopy))) actions.push("copy")
  }
  if (cloud?.linked && cloud.readable && cloud.waiting) actions.push("cloud")
  if (knownGaps.some(row => !row.accepted)) actions.push("accept")
  return actions
}
