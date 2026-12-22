import { isGuid } from "../../shared/security"
import { matchAuditEvents, publicAuditNote } from "../../shared/reports/change-report"
import type { RouteModule } from "../api/host"
import type { FeatureDeps } from "../features/deps"
import { DOMAINS } from "../features/domains"
import { readAudit } from "../features/reports"
import type { DriftJobs } from "./jobs"

interface DriftSettings {
  includeActors: boolean
}

export interface DriftAttribution {
  items: Array<{ id: string; at: string; who: string | null }>
  note: string | null
}

const EMPTY: DriftAttribution = { items: [], note: null }

export function driftAttributionRoutes(jobs: Pick<DriftJobs, "result">, deps: FeatureDeps): Record<string, RouteModule> {
  return {
    "/api/drift-attribution": {
      POST: async (request) => {
        const body = await request.json().catch(() => null) as Record<string, unknown> | null
        if (!isGuid(body?.tenantId)) return Response.json({ error: "Select a tenant first." }, { status: 400 })
        const tenantId = body.tenantId.toLowerCase()
        if (!deps.tenant(tenantId)) return Response.json({ error: "This tenant is no longer connected." }, { status: 404 })
        const settings = () => deps.records.current<DriftSettings>(DOMAINS.driftSettings, tenantId)[0]

        if (body.action === "settings") {
          const current = settings()
          if (typeof body.includeActors !== "boolean") return Response.json({ includeActors: current?.includeActors === true })
          const patch = { includeActors: body.includeActors }
          const meta = { actor: null, reason: "Changed drift attribution preference" }
          if (current) deps.records.update<DriftSettings>(DOMAINS.driftSettings, tenantId, current.id, (value) => ({ ...value, ...patch }), meta)
          else deps.records.create(DOMAINS.driftSettings, tenantId, patch, meta)
          return Response.json(patch)
        }
        if (body.action !== "lookup") return Response.json({ error: "Unknown action" }, { status: 400 })

        const result = jobs.result(tenantId)
        if (!result?.drifts.length || result.jobId !== body.jobId || settings()?.includeActors !== true) return Response.json(EMPTY)
        try {
          // Single-tenant drift requires a connected, entitled tenant on any plan.
          await deps.plan(tenantId)
          const audit = await readAudit(deps, tenantId, result)
          if (settings()?.includeActors !== true || jobs.result(tenantId)?.jobId !== result.jobId) return Response.json(EMPTY)
          if ("error" in audit) return Response.json({ items: [], note: publicAuditNote(audit.error) })

          const events = audit.changes.sort((a, b) => a.at.localeCompare(b.at))
          const items = result.drifts.flatMap((entry) => {
            const event = matchAuditEvents(entry, events, result).at(-1)
            return event ? [{ id: entry.id, at: event.at, who: event.actorUpn ?? event.actorAppName ?? null }] : []
          })
          return Response.json({ items, note: publicAuditNote(audit.note) } satisfies DriftAttribution)
        } catch {
          return Response.json({ items: [], note: "The audit log could not be read." })
        }
      },
    },
  }
}
