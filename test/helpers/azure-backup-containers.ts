import { randomUUID } from "node:crypto"
import { BACKUP_CONTAINER } from "../../src/shared/constants"
import { LARGE_BACKUP_CONTAINER } from "../../src/shared/backup-storage"

/** Exercise real Blob Storage without sharing a backup, retention or metadata namespace with another run. */
export function azureBackupContainers(account: string, token: () => Promise<string>, network: typeof fetch) {
  if (!/^[a-z0-9]{3,24}$/.test(account)) throw new Error("Expected an Azure lab storage account name")
  const origin = `https://${account}.blob.core.windows.net`
  const run = randomUUID()
  const containers = new Map<string, string>()
  const control = async (name: string, method: string, headers: Record<string, string> = {}) =>
    network(`${origin}/${name}?restype=container`, {
      method, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: "Bearer " + await token(), "x-ms-date": new Date().toUTCString(), "x-ms-version": "2021-12-02", ...headers },
    })

  const isolated: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (!url.hostname.replace(/\.$/, "").endsWith(".blob.core.windows.net")) return network(input, init)
    const [, container, ...path] = url.pathname.split("/")
    const name = containers.get(container!)
    if (url.origin !== origin || !name) throw new Error("Unexpected lab storage destination")
    url.pathname = "/" + [name, ...path].join("/")
    // Keep the original body length. Rebuilding a PUT from a request stream sends
    // chunked transfer encoding, which Azure Blob Storage refuses.
    if (!(input instanceof Request)) return network(url, { ...init, redirect: "error" })
    const request = new Request(input, init)
    return network(url, { method: request.method, headers: request.headers, signal: request.signal, redirect: "error",
      body: request.body && await request.arrayBuffer() })
  }

  return {
    fetch: isolated,
    async create() {
      for (const container of [BACKUP_CONTAINER, LARGE_BACKUP_CONTAINER, "tenant-metadata"]) {
        const name = `e2e-tenuvault-${run.slice(0, 18)}-${container}`
        const created = await control(name, "PUT", { "x-ms-meta-tvsrun": run })
        if (created.status !== 201) throw new Error(`Lab container creation failed (${created.status})`)
        containers.set(container, name)
      }
    },
    async cleanup() {
      const names = [...containers.values()]
      containers.clear()
      const results = await Promise.allSettled(names.map(async name => {
        const check = await control(name, "HEAD")
        const modified = check.headers.get("last-modified")
        if (!check.ok || check.headers.get("x-ms-meta-tvsrun") !== run || !modified) throw new Error(`Cannot confirm ownership of ${name}`)
        const removed = await control(name, "DELETE", { "If-Unmodified-Since": modified })
        if (removed.status !== 202 || (await control(name, "HEAD")).status !== 404) throw new Error(`Cannot confirm removal of ${name}`)
      }))
      const failures = results.filter(result => result.status === "rejected")
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Lab storage cleanup failed")
    },
  }
}
