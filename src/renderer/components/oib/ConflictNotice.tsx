import { AlertTriangle } from "lucide-react"
import type { OibPolicyConflict } from "../../../shared/oib/types"

export interface ConflictNoticeEntry {
  conflict: OibPolicyConflict
  detail?: string
}

export function ConflictNotice({ entries, title, description }: { entries: ConflictNoticeEntry[]; title: string; description: string }) {
  if (!entries.length) return null
  return <section role="note" aria-label={title} className="rounded-2xl bg-amber-50 p-4 text-sm text-amber-950">
    <h3 className="flex items-center gap-2 font-medium"><AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />{title}</h3>
    <p className="mt-1 text-xs leading-5">{description}</p>
    <ul className="mt-2 list-disc space-y-1 pl-5 text-xs">
      {entries.map(({ conflict, detail }) => <li key={`${conflict.first.oibId}:${conflict.second.oibId}`}>
        <span>{conflict.first.name} and {conflict.second.name}</span>{detail && <span>: {detail}</span>}
      </li>)}
    </ul>
  </section>
}
