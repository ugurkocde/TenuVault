import { graphContinuation } from "../../../shared/graph-continuation"

type GraphItem = Record<string, unknown>

/** Both audit collections select an event ID and time. Only a valid empty array means no events. */
export function* auditEvents(body: GraphItem): Generator<GraphItem> {
  if (!Array.isArray(body?.value)) throw new Error("Microsoft Graph returned an unreadable audit page.")
  for (const event of body.value) {
    if (!event || typeof event !== "object" || Array.isArray(event) ||
        typeof event.id !== "string" || !event.id.trim() ||
        typeof event.activityDateTime !== "string" || !Number.isFinite(Date.parse(event.activityDateTime))) {
      throw new Error("Microsoft Graph returned an incomplete audit event.")
    }
    yield event
  }
}

function checkedPath(first: string, next: unknown, seen: Set<string>): string {
  const root = typeof next === "string" && /^https:\/\/graph\.microsoft\.com\/(?:beta|v1\.0)\//.exec(next)?.[0]
  if (!root || typeof next !== "string") throw new Error("Microsoft Graph returned an invalid audit continuation link.")
  const cursor = [...new URL(next).searchParams].some(([key, value]) => /^\$?skip(token)?$/i.test(key) && value.trim())
  if (!cursor) throw new Error("Microsoft Graph returned an audit continuation without a page cursor.")
  const start = new URL(root + first).href
  seen.add(start)
  const path = graphContinuation(start, next, seen)
  // Graph can omit the filter, which graphContinuation restores. The resulting
  // request must still advance, including when resuming a saved page.
  if (new URL(path).href === start) throw new Error("Microsoft Graph repeated an audit page.")
  return path.slice(root.length)
}

/** Recheck older saved pages against the current collection and overlap window. */
export function resumeAuditPath(fresh: string, saved: string | null, initial?: string): string {
  if (!saved || saved === fresh) return fresh
  // On the very first capped poll the saved watermark is the window start.
  // Only later fresh polls subtract the overlap from that watermark.
  for (const window of [fresh, initial]) {
    if (!window) continue
    try { return checkedPath(window, "https://graph.microsoft.com/beta/" + saved, new Set()) }
    catch { /* An invalid or expired saved page can be replaced by the overlap query. */ }
  }
  return fresh
}

/** Validate after reading the events so a report can keep them even if the next link is broken. */
export function nextAuditPath(body: GraphItem, first: string, seen: Set<string>): string | null {
  if (!Object.hasOwn(body, "@odata.nextLink")) return null
  return checkedPath(first, body["@odata.nextLink"], seen)
}
