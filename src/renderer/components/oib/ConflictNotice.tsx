import { useUiText } from "@desktop/lib/i18n"
import { AlertTriangle } from "lucide-react"
import type { OibPolicyConflict } from "../../../shared/oib/types"

export interface ConflictNoticeEntry {
  conflict: OibPolicyConflict
  /** A complete sentence. */
  detail?: string
}

export function ConflictNotice({ entries, title, level = 3 }: { entries: ConflictNoticeEntry[]; title: string; level?: 3 | 4 }) {
  const ui = useUiText()
  if (!entries.length) return null
  const Heading = level === 4 ? "h4" : "h3"
  return <section role="note" aria-label={title} className="rounded-2xl bg-amber-50 p-4 text-[13px] text-amber-950">
    <Heading className="flex items-center gap-2 font-medium text-balance"><AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />{title}</Heading>
    <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-pretty">
      {entries.map(({ conflict, detail }) => <li key={`${conflict.first.oibId}:${conflict.second.oibId}`}>
        <span>{ui("oib.withFirstNameDontDeploy", { firstName: conflict.first.name, secondName: conflict.second.name })}</span>{detail && <span> {detail}</span>}
      </li>)}
    </ul>
  </section>
}
