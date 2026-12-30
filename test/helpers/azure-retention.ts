import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import type { AzureSettings } from "../../src/main/settings-transfer/azure"

/** Exercise the desktop's queue and retention callbacks without launching Electron. */
export function desktopRetention(azureSettings: AzureSettings, runStarted: () => void, ids: string[] = []) {
  const main = readFileSync("src/main/index.ts", "utf8")
  const queued = main.match(/onQueued: (\(job, request\) => \{[\s\S]*?\n    \}),/)![1]
  const hold = main.match(/holdRetention: (.*),/)![1]
  const destinations = new Map<string, string[]>()
  const hooks = runInNewContext(`({ onQueued: ${queued}, holdRetention: ${hold} })`, {
    cleanupHolds: new Map(), azureSettings, destinations,
    copies: { waiting: () => false, configs: () => ids.map(id => ({ id })) }, headless: true,
    health: { runStarted },
  }) as {
    onQueued(job: { id: string; tenantId: string; storageAccountName: string }, request?: { trigger: "scheduled" }): void
    holdRetention(tenant: string, jobId: string): boolean | "follower" | "unconfirmed"
  }
  return { hooks, destinations }
}
