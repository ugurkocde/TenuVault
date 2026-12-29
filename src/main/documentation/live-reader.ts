import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import type { LiveProgress } from "../../shared/documentation"
import { graphContinuation } from "../../shared/graph-continuation"
import type { GraphVersion, Item } from "../../shared/intune/registry"
import { withAbort } from "../with-abort"

interface ReadOptions {
  version?: GraphVersion
  headers?: Readonly<Record<string, string>>
}

export interface LiveReader {
  readonly tenantId: string
  readonly signal: AbortSignal
  progress: (event: Omit<LiveProgress, "job" | "workload">) => void
  get: (path: string, options?: ReadOptions) => Promise<Item>
  list: (path: string, options?: ReadOptions) => Promise<Item[]>
}

function object(value: unknown): value is Item {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// Only the built-in collectors supply paths. Follow Graph paging tokens verbatim
// after checking the host, API version, collection and filter on every page.
export function liveReader(tenantId: string, graph: GraphCall, signal: AbortSignal, progress: LiveReader["progress"]): LiveReader {
  let remaining = 160 * 1024 * 1024
  let calls = 0
  const check = () => signal.throwIfAborted()
  const get = async (path: string, options: ReadOptions = {}) => {
    check()
    // Settings Catalog reads settings and assignments separately for every
    // policy. Leave room for both, paging, and group lookups in large tenants.
    if (!/^[a-z]/i.test(path) || /[\\#]/.test(path) || path.includes("://") || ++calls > 12_000 || remaining <= 0)
      throw Error("Invalid or excessive configuration read")
    // A GET may still be in flight or waiting for Retry-After. Stop waiting
    // immediately and prevent the caller from starting any further attempts.
    const { status, body } = await withAbort(
      () => graph("GET", path, undefined, { ...options, beforeAttempt: check }), signal,
    )
    check()
    if (status !== 200 || !object(body) || body.error)
      throw Object.assign(Error("Configuration read failed"), { status })
    remaining -= Buffer.byteLength(JSON.stringify(body))
    if (remaining < 0) throw Error("Configuration read limit reached")
    return body
  }
  return {
    tenantId, signal, progress, get,
    async list(path, options) {
      const root = `https://graph.microsoft.com/${options?.version ?? "beta"}/`
      const start = new URL(path, root).href
      const seen = new Set<string>()
      const items: Item[] = []
      let next = start
      for (;;) {
        const url = graphContinuation(start, next, seen)
        if (!url.startsWith(root) || seen.size > 500) throw Error("Invalid configuration continuation")
        const page = await get(url.slice(root.length), options)
        if (!Array.isArray(page.value) || !page.value.every(object) || items.length + page.value.length > 25_000)
          throw Error("Invalid or excessive configuration list")
        for (const item of page.value) items.push(item)
        const link = page["@odata.nextLink"]
        if (link === undefined) return items
        if (typeof link !== "string" || !link.trim()) throw Error("Invalid configuration continuation")
        next = new URL(link, root).href
      }
    },
  }
}
