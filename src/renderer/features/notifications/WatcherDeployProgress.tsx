import { type UiKey, UiText, uiKnown, uiLanguage, uiSource, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { Check, CheckCircle2, Copy, Loader2, TriangleAlert } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { toast } from "../../lib/toast"
import { RESERVED_HEADER_MESSAGE } from "../../../shared/notifications/webhook-presets"
import { usesReservedHeader, webhookSetupArguments, type WatcherSetupWebhook } from "../../../shared/notifications/setup"
import { notificationsApi, type WatcherDeployView } from "./api"

const VARIABLE_NAMES: Record<string, string | UiKey> = {
  teams: "TenuVaultTeamsWebhookUrl",
  mail: uiSource("notifications.tenuvaultmailsenderAndTenuvaultmailrecipients"),
}

/**
 * The live state of one in-app watcher setup: its steps, the one admin action it may be
 * waiting for, and Continue or Stop. The setup itself runs in the main process, so this
 * panel can close and reopen without losing it.
 */
export function WatcherDeployProgress({ tenant, job, webhook, onJob, onChanged }: {
  tenant: Tenant
  job: WatcherDeployView
  /** The webhook channel the watcher takes over, for the exact parameters of the setup script. */
  webhook?: WatcherSetupWebhook
  onJob: (job: WatcherDeployView) => void
  onChanged: () => void
}) {
  const ui = useUiText()
  const [busy, setBusy] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const act = async (key: string, run: () => Promise<{ job: WatcherDeployView }>) => {
    setBusy(key)
    try {
      const result = await run()
      onJob(result.job)
      onChanged()
    } catch (error) {
      toast(error instanceof Error ? uiKnown(error.message) : ui("notifications.theAzureWatcherSetupCould"), "error")
    } finally {
      setBusy(null)
    }
  }
  const copySnippet = async () => {
    if (!job.grantSnippet) return
    try {
      await navigator.clipboard.writeText(job.grantSnippet)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (error) {
      toast(ui("common.copyingFailedError", { error: error instanceof Error ? uiKnown(error.message) : String(error) }), "error")
    }
  }
  const blocked = job.state === "blocked" || job.state === "failed" || job.state === "interrupted"
  // The setup script writes the webhook as one variable, so it is not set by hand like the others.
  const byHand = job.plan.destinationKinds.filter((kind) => kind !== "webhook")
  const webhookArgs = webhookSetupArguments(webhook)
  const variables = new Intl.ListFormat(uiLanguage(), { type: "conjunction" }).format(byHand.map((kind) => ui(VARIABLE_NAMES[kind]!)))
  const findings = job.findings.filter((finding) => finding.severity !== "info")
  return (
    <div className="space-y-3" aria-live="polite">
      <p className="text-sm text-gray-800">
        {job.state === "complete"
          ? ui("notifications.theAzureWatcherRanThese")
          : job.mode === "create"
            ? ui("notifications.creatingAutomationAccountNameIn", { automationAccountName: job.plan.automationAccountName, resourceGroupName: job.plan.resourceGroupName })
            : ui("notifications.checkingAutomationAccountNameIn", { automationAccountName: job.plan.automationAccountName, resourceGroupName: job.plan.resourceGroupName })}
      </p>
      <ol className="space-y-1.5 text-sm" aria-label={ui("notifications.azureWatcherSetupSteps")}>
        {job.steps.map((step) => (
          <li key={step.id} className="flex items-start gap-2">
            {step.status === "done"
              ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-700" aria-hidden="true" />
              : step.status === "running"
                ? <Loader2 className="mt-0.5 h-4 w-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                : step.status === "blocked" || step.status === "failed"
                  ? <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                  : <span className="mt-0.5 size-4 shrink-0 rounded-full border border-gray-300" aria-hidden="true" />}
            <span className="text-gray-800">
              <span className="font-medium text-gray-900">{uiKnown(step.label)}</span>
              {step.detail && <span className="text-gray-700">: {uiKnown(step.detail)}</span>}
              {step.status === "skipped" && <span className="text-gray-600">{" "}{ui("notifications.notNeeded")}</span>}
            </span>
          </li>
        ))}
      </ol>

      {findings.length > 0 && (
        <ul className="space-y-1.5 text-sm" aria-label={ui("notifications.azureChecks")}>
          {findings.slice(0, 5).map((finding) => (
            <li key={`${finding.code}-${finding.message}`} className={`flex gap-2 ${finding.severity === "block" ? "text-red-700" : "text-amber-800 dark:text-amber-200"}`}>
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{uiKnown(finding.message)}</span>
            </li>
          ))}
        </ul>
      )}

      {job.blockedReason === "needs-admin" && (
        <div className="space-y-2">
          <p className="text-sm text-gray-800">
            {job.principalId
              ? <UiText id="notifications.theWatcherIdentityPrincipalId" values={{ principalId: job.principalId, roles: job.graphRoles.join(", ") }} components={{ code: <code className="font-mono text-xs" /> }} />
              : ui("notifications.theWatcherIdentityNeedsRoles", { roles: job.graphRoles.join(", ") })}{" "}
            {ui("notifications.aGlobalAdministratorOrPrivileged")}
          </p>
          {job.grantSnippet && (
            <>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{job.grantSnippet}</pre>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => void copySnippet()}>
                  {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
                  {copied ? ui("common.copied") : ui("notifications.copyCommands")}
                </Button>
                {!job.ack.grantRoles && job.graphRoleStatus === "missing" && (
                  <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void act("grant", () => notificationsApi.watcherDeployConfirm(tenant, job.id, "grant"))}>
                    {ui("notifications.assignThemFromThisSign")}
                  </Button>
                )}
                <Button type="button" size="sm" disabled={busy !== null} onClick={() => void act("roles", () => notificationsApi.watcherDeployConfirm(tenant, job.id, "roles"))}>
                  {ui("notifications.rolesAreAssignedCheckAgain")}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {job.blockedReason === "needs-destination" && (
        <div className="space-y-2">
          {byHand.length < job.plan.destinationKinds.length && (webhookArgs === null || usesReservedHeader(webhook) ? (
            <p className="text-sm text-red-700" role="alert">{uiKnown(webhookArgs === null ? "The header name is not allowed." : RESERVED_HEADER_MESSAGE)}</p>
          ) : (
            <>
              <p className="text-sm text-gray-800">{ui("notifications.setTheWebhookWithTheScript")}</p>
              <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{webhookArgs}</pre>
            </>
          ))}
          <p className="text-sm text-gray-800">
            {byHand.length > 0 && <>{byHand.includes("mail")
              ? ui("notifications.setVariablesOnTheAutomationAccount", { variables })
              : ui("notifications.setVariablesOnTheAutomation", { variables })}{" "}</>}
            {ui("notifications.aWatcherWithoutADestination")}
          </p>
          <Button type="button" size="sm" disabled={busy !== null} onClick={() => void act("destination", () => notificationsApi.watcherDeployConfirm(tenant, job.id, "destination"))}>
            {ui("notifications.destinationIsSetCheckAgain")}
          </Button>
        </div>
      )}

      {blocked && job.blockedReason !== "needs-admin" && job.blockedReason !== "needs-destination" && (
        <div className="space-y-2">
          {job.error && <p className="text-sm text-red-700" role="alert">{uiKnown(job.error)}</p>}
          {job.blockedReason === "plan-changed" && (
            <p className="text-sm text-gray-700">{ui("notifications.toUseTheChangedPlan")}</p>
          )}
          <Button type="button" size="sm" disabled={busy !== null} onClick={() => void act("resume", () => notificationsApi.watcherDeployResume(tenant, job.id))}>
            {job.blockedReason === "roles-not-effective" || job.blockedReason === "waiting-heartbeat" || job.blockedReason === "test-timeout" ? ui("common.checkAgain") : ui("notifications.continueSetup")}
          </Button>
        </div>
      )}

      {job.state !== "complete" && job.state !== "cancelled" && (
        <div className="flex flex-wrap items-center gap-2">
          {job.state === "running" && <span className="text-sm text-gray-600">{ui("notifications.youCanCloseThisThe")}</span>}
          <Button type="button" variant="ghost" size="sm" disabled={busy !== null} onClick={() => void act("cancel", () => notificationsApi.revokeWatcherDeploy(tenant, job.id))}>
            {ui("notifications.stopSetup")}
          </Button>
        </div>
      )}
      {job.state === "cancelled" && <p className="text-sm text-gray-700">{ui("notifications.stoppedAnythingAlreadyCreatedIn")}{job.alertsHash ? ` ${ui("notifications.theseAlertsWereAlreadySent")}` : ""}</p>}
    </div>
  )
}
