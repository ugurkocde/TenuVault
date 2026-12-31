import { AsyncLocalStorage } from "node:async_hooks"
import { workloadsForFolder, type Workload } from "../../shared/managed-access"

// Async context follows the queued engine job without adding a capability to
// the wire format or to persisted retry requests.
const safety = new AsyncLocalStorage<{ tenant: string; workloads: readonly Workload[] }>()
export function withSafetyBackup<T>(tenant: string, folders: string[], start: () => T) {
  return safety.run({ tenant: tenant.toLowerCase(), workloads: [...new Set(folders.flatMap(workloadsForFolder))] }, start)
}
export function safetyWorkloads(tenant: string) {
  const operation = safety.getStore()
  return operation?.tenant === tenant.toLowerCase() ? operation.workloads : undefined
}
