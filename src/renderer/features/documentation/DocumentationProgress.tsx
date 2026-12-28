import { useLayoutEffect, useState } from "react"
import { Button } from "~/components/ui/button"
import type { DocumentFormat, LiveProgress, Workload } from "../../../shared/documentation"
import { RunOverlay } from "../../components/RunOverlay"
import { bridge } from "../../lib/bridge"
import { uiKnown, useUiText } from "../../lib/i18n"
import { productName } from "./ConfigurationPicker"

export function DocumentationProgress({ operation, scope, job, cancelling, cancel }: {
  operation: "load" | DocumentFormat
  scope: Workload[]
  job: string
  cancelling?: boolean
  cancel: () => void
}) {
  const ui = useUiText()
  // Keep the loaded picker mounted without rerendering it for each progress event.
  const [progress, setProgress] = useState<LiveProgress>()
  useLayoutEffect(() => {
    if (operation !== "load") return
    return bridge.documentation.onProgress(event => {
      if (event.job === job) setProgress(event)
    })
  }, [operation, job])
  const actions = <Button variant="outline" disabled={cancelling} onClick={cancel}>
    {ui(cancelling ? "common.cancelling" : "common.cancel")}
  </Button>
  if (operation !== "load") {
    const title = ui("documentation.creating")
    return <RunOverlay ariaLabel={title} title={title} progressLabel={title} percent={null}
      subtitle={ui(operation === "pdf" ? "common.pdf" : "documentation.word")}
      actions={actions} focusFallbackSelector={`[data-document-export="${operation}"]`} />
  }

  // Each selected product is one step. Within it, use the actual section count,
  // including work on individual configurations during longer Intune reads.
  const index = progress ? scope.indexOf(progress.workload) : 0
  const rows = progress?.itemsTotal && progress.processed !== undefined
    ? { completed: progress.processed, total: progress.itemsTotal } : undefined
  const fraction = rows ? rows.completed / rows.total : 0
  const finished = progress && progress.completed === progress.total
  const preparing = finished && index === scope.length - 1
  const percent = progress ? Math.min(preparing ? 100 : 99,
    Math.round(100 * (index + (progress.completed + fraction) / progress.total) / scope.length)) : null
  const title = ui("documentation.readingLive")
  const detail = !progress ? uiKnown("Connecting to Microsoft Graph") : preparing ? ui("documentation.preparingSelection") : uiKnown(progress.label)
  const counts = progress ? [
    ui("documentation.sectionsRead", { completed: progress.completed, total: progress.total }),
    rows && ui("documentation.configurationsRead", rows),
  ].filter(Boolean).join(" · ") : ""
  const product = ui(productName[scope[index]!])
  return <RunOverlay ariaLabel={title} title={title} progressLabel={title} percent={percent}
    subtitle={scope.length === 1 ? product : undefined}
    detail={detail} subDetail={counts}
    progressValueText={[product, detail, counts].filter(Boolean).join(" · ")}
    steps={scope.length === 1 ? undefined : scope.map((workload, i) => ({
      label: ui(productName[workload]),
      state: i < index || (i === index && finished) ? "done" : i === index ? "current" : "waiting",
    }))}
    actions={actions} focusFallbackSelector="[data-documentation-focus]" />
}
