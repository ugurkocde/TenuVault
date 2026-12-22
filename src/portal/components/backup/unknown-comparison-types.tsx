import { uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { LEGACY_COMPARISON_NOTICE } from "../../../shared/intune/backup-read-coverage"
import type { DriftWarning } from "../../../shared/intune/drift"
import { BackupTypeDetails } from "@desktop/components/BackupCoverage"
import { NoticeCard } from "@desktop/components/NoticeCard"

export const NO_CHANGES_IN_COMPARED_TYPES = uiSource("unknownComparisonTypes.noChangesFoundInThe")

export function typesNotCompared(count: number): string {
  return uiText("common.countTypesNotCompared", { count })
}

export function UnknownComparisonTypes({ folders = [], legacyReadFailure, warnings = [] }: {
  folders?: string[]
  legacyReadFailure?: boolean
  warnings?: readonly DriftWarning[]
}) {
  const ui = useUiText()
  const unique = [...new Set(folders)]
  const files = [...new Map(warnings.map(warning => [`${warning.backup}/${warning.file}`, warning])).values()]
  if (!unique.length && !legacyReadFailure && !files.length) return null
  const summary = [
    unique.length && ui("unknownComparisonTypes.countTypesNotCompared", { count: unique.length }),
    files.length && ui("unknownComparisonTypes.countFilesCouldNotBe", { count: files.length }),
  ].filter(Boolean).join(" ") || ui("common.someOlderBackupFilesCould")
  return <NoticeCard summary={summary} tone={files.length ? "error" : "neutral"} details={<>
    {legacyReadFailure && <p>{uiKnown(LEGACY_COMPARISON_NOTICE)}</p>}
    {unique.length > 0 && <p>{ui("unknownComparisonTypes.theseTypesWereOutsideThe")}</p>}
    <BackupTypeDetails entries={unique.map(folder => ({ folder, detail: null }))} />
    {files.length > 0 && <ul className="space-y-1">{files.map(warning => <li key={`${warning.backup}/${warning.file}`}>
      <span className="font-mono">{warning.backup}/{warning.file}</span>: {uiKnown(warning.message)}
    </li>)}</ul>}
  </>} />
}
