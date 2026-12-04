import { AlertTriangle } from "lucide-react"
import type { OibPolicyConflict } from "../../../shared/oib/types"

export interface ConflictNoticeEntry {
  conflict: OibPolicyConflict
  detail?: string
}

export function ConflictNotice({ entries, title }: { entries: ConflictNoticeEntry[]; title: string }) {
  if (!entries.length) return null
  return <section role="note" aria-label={title} className="rounded-2xl bg-amber-50 p-4 text-[13px] text-amber-950">
    <h3 className="flex items-center gap-2 font-medium text-balance"><AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />{title}</h3>
    <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-pretty">
      {entries.map(({ conflict, detail }) => <li key={`${conflict.first.oibId}:${conflict.second.oibId}`}>
        <span>With '{conflict.first.name}', don't deploy '{conflict.second.name}' because they configure the same feature differently.</span>{detail && <span> {detail}.</span>}
      </li>)}
    </ul>
  </section>
}
