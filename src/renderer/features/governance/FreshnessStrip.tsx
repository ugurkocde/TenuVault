import { useUiText } from "@desktop/lib/i18n"
import { Chip } from "~/components/dashboard/tiles"
import { formatDate } from "../scores/api"

/**
 * Where the evidence on a Governance screen came from and how old it is, in one line.
 * Every Governance tab reads a different snapshot (a saved comparison, a backup, a
 * stored assessment), so each names its source instead of reading as live truth.
 */
export function FreshnessStrip({ source, at, stale = false, staleLabel }: { source: string; at: string | null; stale?: boolean; staleLabel?: string }) {
  const ui = useUiText()
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
      <span>
        {at ? ui("governance.sourceSourceDate", { source, date: formatDate(at) }) : ui("governance.sourceSourceNoEvidenceYet", { source })}
      </span>
      {stale && at && <Chip tone="warning">{staleLabel ?? ui("common.stale")}</Chip>}
    </p>
  )
}
