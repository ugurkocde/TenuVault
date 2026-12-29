import { randomUUID } from "node:crypto"
import type { HistoryPage, HistoryRequest, Rights } from "../../shared/managed-access"
import { ServiceError } from "./access"

type Operation = {
  lastPoll: number
  actor: string
  key: string
  controller: AbortController
  expiry: NodeJS.Timeout
  limit: NodeJS.Timeout
  result: Promise<HistoryPage | Error>
  partial?: HistoryPage
}

export function rightsKey(rights: Rights) {
  return Object.keys(rights).sort().map(key => [key, [...rights[key as keyof Rights] ?? []].sort()])
}

// The host serializes frames. Only wait briefly for I/O, then release the pipe.
// Uncollected results count against the same quotas as active work.
export function historyOperations(run: (query: HistoryRequest, rights: Rights, actor: string, signal: AbortSignal,
  progress: (page: HistoryPage) => void) => Promise<HistoryPage>, shutdown?: AbortSignal) {
  const operations = new Map<string, Operation>()
  function remove(id: string) {
    const op = operations.get(id)
    if (!op) return
    operations.delete(id)
    clearTimeout(op.expiry)
    clearTimeout(op.limit)
    op.controller.abort()
  }
  shutdown?.addEventListener("abort", () => { for (const id of operations.keys()) remove(id) }, { once: true })
  return async (request: HistoryRequest, rights: Rights, actor: string): Promise<HistoryPage> => {
    if (shutdown?.aborted) throw new ServiceError("unavailable")
    if (!request || typeof request !== "object") throw new ServiceError("denied")
    const { continuation, cancel, restoreOnly, ...query } = request
    if (restoreOnly !== undefined) {
      if (restoreOnly !== true) throw new ServiceError("denied")
      const allowed = rights.restore ?? []
      rights = { ...rights, "history.read": rights["history.read"]?.filter(id => allowed.includes(id)) }
    }
    if (cancel !== undefined) {
      if (cancel !== true || !continuation) throw new ServiceError("denied")
      if (operations.get(continuation)?.actor === actor) remove(continuation)
      return { cancelled: true }
    }
    const key = JSON.stringify([query, rightsKey(rights)])
    const id = continuation ?? randomUUID()
    let op = operations.get(id)
    if (continuation !== undefined) {
      if (!op || op.actor !== actor) return { retry: "expired" }
      if (op.key !== key) {
        remove(id)
        throw new ServiceError("denied")
      }
      op.lastPoll = Date.now()
      op.expiry.refresh()
    } else {
      const own = [...operations].filter(([, item]) => item.actor === actor)
      if (operations.size >= 12 || own.length >= 3) {
        const oldest = own.sort((a, b) => a[1].lastPoll - b[1].lastPoll)[0]
        if (!oldest || Date.now() - oldest[1].lastPoll < 5000) return { retry: "busy" }
        remove(oldest[0])
      }
      const controller = new AbortController()
      op = {
        actor, key, controller, lastPoll: Date.now(),
        expiry: setTimeout(() => remove(id), 30_000).unref(),
        limit: setTimeout(() => remove(id), 600_000).unref(),
        result: run(query, rights, actor, controller.signal, page => { op!.partial = page })
          .catch(error => error instanceof ServiceError ? error : new ServiceError("unavailable")),
      }
      operations.set(id, op)
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([op.result, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 450) })])
      if (op.controller.signal.aborted) return { retry: "expired" }
      if (!result && !op.partial) return { continuation: id }
      remove(id)
      if (result instanceof Error) throw result
      return result ?? op.partial!
    } finally { clearTimeout(timer) }
  }
}

// Only cache an ongoing transfer's already verified representation. A fresh
// offset-zero read always checks storage again, including on local volumes.
export function transferCache(shutdown?: AbortSignal) {
  const entries = new Map<string, { actor: string; bytes: Buffer; redacted: boolean; timer: NodeJS.Timeout }>()
  function remove(key: string) {
    clearTimeout(entries.get(key)?.timer)
    entries.delete(key)
  }
  shutdown?.addEventListener("abort", () => { for (const key of entries.keys()) remove(key) }, { once: true })
  return {
    get(key: string) {
      const item = entries.get(key)
      item?.timer.refresh()
      return item
    },
    put(key: string, actor: string, bytes: Buffer, redacted: boolean) {
      remove(key)
      for (const owner of [actor, undefined]) {
        const items = [...entries].filter(([, value]) => !owner || value.actor === owner)
        let size = items.reduce((sum, [, value]) => sum + value.bytes.length, bytes.length)
        const limit = (owner ? 64 : 192) * 1024 * 1024
        for (const [id, value] of items) {
          if (size <= limit) break
          size -= value.bytes.length
          remove(id)
        }
      }
      entries.set(key, { actor, bytes, redacted, timer: setTimeout(() => remove(key), 60_000).unref() })
    },
  }
}
