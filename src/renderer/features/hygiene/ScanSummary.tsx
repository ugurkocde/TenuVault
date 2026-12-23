import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { Chip, Fact } from "~/components/dashboard/tiles"
import { formatDate, HYGIENE_GROUP_READ_HINT, type Scan } from "./api"

const REASONS: Record<string, UiKey> = { excluded: uiSource("hygiene.leftOutOfTheBackup"), skipped: uiSource("hygiene.skippedMissingPermission"), unlicensed: uiSource("hygiene.skippedNoLicense"), signedIn: uiSource("hygiene.skippedSignedInOnly"), failed: uiSource("hygiene.couldNotBeRead"), unreadable: uiSource("hygiene.backupFilesUnreadable") }

/** The latest scan: source backup, collection date, coverage and the checks that could not be made. */
export function ScanSummary({ scan, ruleName }: { scan: Scan; ruleName: (id: string) => string }) {
  const ui = useUiText()
  return (
    <div className="space-y-4">
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label={ui("hygiene.collected")}>{formatDate(scan.collectedAt)}</Fact>
        <Fact label={ui("hygiene.sourceBackup")}>{scan.backupId}</Fact>
        <Fact label={ui("hygiene.objectsInspected")}>{scan.itemCount}</Fact>
        <Fact label={ui("common.findings")}>{ui("hygiene.definiteDefinitePossiblePossible", { definite: scan.counts.definite, possible: scan.counts.possible })}</Fact>
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={scan.completeness === "complete" ? "success" : "warning"}>{scan.completeness === "complete" ? ui("hygiene.completeCollection") : ui("common.partialCollection")}</Chip>
        <Chip tone={scan.notCollected.length ? "warning" : "neutral"}>{ui("hygiene.coveredCountTypesCollectedNot", { coveredCount: scan.covered.length, notCollectedCount: scan.notCollected.length })}</Chip>
        <Chip tone={scan.groupResolution.state === "resolved" || scan.groupResolution.state === "none" ? "neutral" : "warning"}>{ui("hygiene.groups")}{" "}{scan.groupResolution.state === "resolved" ? ui("hygiene.checked") : scan.groupResolution.state === "none" ? ui("hygiene.noneReferenced") : ui("common.unknownInline")}</Chip>
        {scan.catalog && <Chip tone={scan.catalog.state === "checked" ? "neutral" : "warning"}>{ui("hygiene.settingsCatalog")}{" "}{scan.catalog.state === "checked" ? ui("hygiene.checkedCheckedAtTotalDefinitions", { checkedAt: formatDate(scan.catalog.checkedAt), total: scan.catalog.total }) : ui("hygiene.notChecked")}</Chip>}
      </div>
      {scan.partialReason && <p className="text-sm text-amber-800 dark:text-amber-300">{uiKnown(scan.partialReason)}</p>}
      {scan.notCollected.length > 0 && (
        <details className="text-sm text-gray-600">
          <summary className="cursor-pointer rounded-full text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{ui("hygiene.notCollectedNotCleanJust")}</summary>
          <ul className="mt-2 grid gap-1 sm:grid-cols-2">
            {scan.notCollected.map((entry) => <li key={entry.folder}>{uiKnown(entry.label)}: {uiKnown(REASONS[entry.reason] ?? entry.reason)}</li>)}
          </ul>
        </details>
      )}
      {scan.unknowns.length > 0 && (
        <div className="space-y-1 text-sm">
          <p className="font-medium text-gray-800">{ui("hygiene.checksThatCouldNotBe")}</p>
          <ul className="space-y-1 text-gray-600">
            {scan.unknowns.map((unknown) => <li key={unknown.ruleId}>{uiKnown(ruleName(unknown.ruleId))}: {uiKnown(unknown.reason)} ({ui("hygiene.countObjectsShownAsUnknown", { count: unknown.count })}){unknown.ruleId === "missing-group" && !unknown.reason.includes(HYGIENE_GROUP_READ_HINT) && <span className="block">{uiKnown(HYGIENE_GROUP_READ_HINT)}</span>}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}
