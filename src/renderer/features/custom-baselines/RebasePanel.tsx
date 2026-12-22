import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { SettingName, SettingValue } from "~/components/settings/setting-display"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { toast } from "../../lib/toast"
import { KIND_LABEL } from "../baseline-upgrades/api"
import { applyRebase, checkReleases, compareRebase, discardRebase, resolveRebase, type Baseline, type Rebase } from "./api"
import type { SettingNames } from "../../../shared/intune/drift"

const card = "space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
const SETTING_TONE = (kind: string): "neutral" | "coral" | "success" | "warning" | "danger" => (kind === "conflict" || kind === "type-changed" || kind === "unknown-base" ? "danger" : kind === "local-kept" ? "coral" : kind.startsWith("upstream") ? "success" : kind === "unsupported" ? "warning" : "neutral")
const POLICY_LABEL: Record<string, UiKey> = { matched: uiSource("customBaselines.compared"), added: uiSource("customBaselines.newInTheRelease"), removed: uiSource("customBaselines.removedByTheRelease"), "local-missing": uiSource("customBaselines.removedByYou") }

/**
 * Newer OpenIntuneBaseline releases: a three-way comparison of the original release (base), your
 * current version (local) and the new release (upstream). Conflicting edits, changed data types
 * and policies whose platform or template changed need a decision; the result is a new version
 * based on the new release. No tenant is read or changed.
 */
export function RebasePanel({ tenant, baseline, rebases, settingNames, allowed, suggestedCommit, onDeploy, onChanged }: { tenant: Tenant; baseline: Baseline; rebases: Rebase[]; settingNames?: SettingNames | undefined; allowed: boolean; suggestedCommit?: string | null; onDeploy: () => void; onChanged: () => void }) {
  const ui = useUiText()
  const [releases, setReleases] = useState<Array<{ tag: string; commit: string; reference: string }> | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [settings, setSettings] = useState<Record<string, Record<string, "local" | "upstream">>>({})
  const [policies, setPolicies] = useState<Record<string, string>>({})
  const active = rebases.find((entry) => entry.status === "review" || entry.status === "ready") ?? null

  const suggested = baseline.latestKnownRelease ?? (suggestedCommit && /^[0-9a-f]{40}$/i.test(suggestedCommit) ? { commit: suggestedCommit, tag: "" } : null)
  const choicesOfRelease = releases ?? (suggested && suggested.commit !== baseline.provenance.commit ? [suggested] : [])
  const readyToDeploy = rebases.some(entry => entry.status === "applied" && entry.upstream.commit === baseline.provenance.commit)

  const run = async (action: () => Promise<unknown>, success?: string) => {
    setBusy(true)
    try {
      await action()
      if (success) toast(success, "success")
      setSettings({})
      setPolicies({})
      onChanged()
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : ui("common.theRequestFailed"), "error")
    } finally {
      setBusy(false)
    }
  }
  const pending = Object.values(settings).some((entry) => Object.keys(entry).length) || Object.keys(policies).length > 0

  if (baseline.origin !== "oib") return <section className={card}><p className="text-[13px] text-gray-600 dark:text-gray-400 text-pretty">{ui("customBaselines.thisCompanyBaselineComesFrom")}</p></section>

  return (
    <div className="space-y-6">
      <section aria-label={ui("customBaselines.releases")} className={card}>
        <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{ui("customBaselines.1ReviewChanges")}</h3>
        <p className="text-[13px] text-gray-600 dark:text-gray-400 text-pretty">{ui("customBaselines.compareYourBaselineWithA")}</p>
        {allowed && (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
              const result = await checkReleases(tenant, baseline.id)
              setReleases(result.releases)
              if (!result.releases.length) toast(uiKnown(result.warning) ?? ui("customBaselines.theBaselineIsAlreadyBased"), "info")
            })}>{ui("customBaselines.checkForUpdates")}</Button>
            {choicesOfRelease.map((release) => (
              <Button key={release.commit} type="button" disabled={busy || !!active} onClick={() => void run(() => compareRebase(tenant, baseline.id, release.commit), ui("customBaselines.changesAreReadyToReview"))}>{release.tag ? ui("customBaselines.reviewChangesInRelease", { release: release.tag }) : ui("customBaselines.reviewChanges")}</Button>
            ))}
          </div>
        )}
      </section>

      {rebases.map((rebase) => {
        const editable = allowed && (rebase.status === "review" || rebase.status === "ready")
        return (
          <section key={rebase.id} aria-label={uiKnown(rebase.title)} className={card}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{editable ? ui("customBaselines.2ChooseWhatToKeep") : uiKnown(rebase.title)}</h3>
                <p className="text-sm text-gray-500 text-pretty">{editable ? ui("customBaselines.chooseYourValueOrThe") : uiKnown(rebase.summary)}</p>
              </div>
              <Chip tone={rebase.status === "applied" ? "success" : rebase.status === "review" ? "warning" : rebase.status === "discarded" ? "neutral" : "coral"}>{uiKnown(rebase.status)}</Chip>
            </div>
            <ul className="space-y-2">
              {rebase.entries.map((entry) => {
                const expanded = open === `${rebase.id}:${entry.key}`
                const choices = entry.kind === "added" ? [["include", ui("customBaselines.addIt")], ["skip", ui("common.skipIt")]] : entry.kind === "removed" ? [["keep", ui("customBaselines.keepYourPolicy")], ["drop", ui("customBaselines.dropIt")]] : entry.kind === "matched" && entry.blockers.length ? [["local", ui("customBaselines.keepYourPolicy")], ["upstream", ui("customBaselines.takeTheReleasePolicy")]] : []
                return (
                  <li key={entry.key} className="rounded-2xl border border-gray-100 p-3 text-sm dark:border-gray-800">
                    <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : `${rebase.id}:${entry.key}`)} className="flex w-full flex-wrap items-center gap-2 text-left focus-visible:outline focus-visible:outline-2">
                      {expanded ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
                      <Chip tone={entry.kind === "matched" ? "coral" : "neutral"}>{uiKnown(POLICY_LABEL[entry.kind] ?? entry.kind)}</Chip>
                      <span className="min-w-0 flex-1 truncate text-gray-900 dark:text-gray-100">{entry.name}</span>
                      {entry.unresolved > 0 && <Chip tone="danger">{ui("customBaselines.unresolvedToDecide", { unresolved: entry.unresolved })}</Chip>}
                    </button>
                    {expanded && (
                      <div className="mt-3 space-y-3">
                        {entry.blockers.map((blocker) => <p key={blocker} className="rounded-2xl bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 text-pretty">{uiKnown(blocker)}</p>)}
                        {choices.length > 0 && (
                          <label className="flex flex-wrap items-center gap-2 text-xs text-gray-700 dark:text-gray-300">{ui("customBaselines.decision")}
                            <select disabled={!editable} value={policies[entry.key] ?? entry.choice ?? ""} onChange={(event) => setPolicies({ ...policies, [entry.key]: event.target.value })} className="rounded-full border border-gray-200 bg-white px-2 py-1 dark:border-gray-700 dark:bg-gray-900">
                              <option value="" disabled>{ui("customBaselines.choose")}</option>
                              {choices.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                            </select>
                          </label>
                        )}
                        {entry.comparison && !entry.blockers.length && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-left text-xs">
                              <thead className="text-gray-500"><tr><th className="py-1 pr-2 font-medium">{ui("common.setting")}</th><th className="py-1 pr-2 font-medium">{ui("common.outcome")}</th><th className="py-1 pr-2 font-medium">{ui("customBaselines.originalRelease")}</th><th className="py-1 pr-2 font-medium">{ui("customBaselines.yourVersion")}</th><th className="py-1 pr-2 font-medium">{ui("customBaselines.newRelease")}</th><th className="py-1 font-medium">{ui("common.use")}</th></tr></thead>
                              <tbody>
                                {entry.comparison.settings.filter((setting) => setting.kind !== "unchanged").map((setting) => (
                                  <tr key={setting.key} className="border-t border-gray-100 align-top dark:border-gray-800">
                                    <td className="py-1 pr-2"><SettingName settingKey={setting.key} names={settingNames} technical={[setting.base, setting.local, setting.upstream].filter(value => value != null).join("\n")} /></td>
                                    <td className="py-1 pr-2"><Chip tone={SETTING_TONE(setting.kind)} title={uiKnown(setting.note)}>{setting.kind === "local-kept" ? ui("customBaselines.yourEditKept") : uiKnown(KIND_LABEL[setting.kind] ?? setting.kind)}</Chip></td>
                                    <td className="break-words py-1 pr-2 text-gray-600 dark:text-gray-400"><SettingValue value={setting.base} settingKey={setting.key} names={settingNames} serialized /></td>
                                    <td className="break-words py-1 pr-2 text-gray-600 dark:text-gray-400"><SettingValue value={setting.local} settingKey={setting.key} names={settingNames} serialized /></td>
                                    <td className="break-words py-1 pr-2 text-gray-600 dark:text-gray-400"><SettingValue value={setting.upstream} settingKey={setting.key} names={settingNames} serialized /></td>
                                    <td className="py-1">
                                      {setting.needsResolution ? (
                                        <select aria-label={ui("common.chooseValue")} disabled={!editable} value={settings[entry.key]?.[setting.key] ?? entry.resolutions[setting.key] ?? ""} onChange={(event) => setSettings({ ...settings, [entry.key]: { ...settings[entry.key], [setting.key]: event.target.value as "local" | "upstream" } })} className="rounded-full border border-gray-200 bg-white px-2 py-1 dark:border-gray-700 dark:bg-gray-900">
                                          <option value="" disabled>{ui("customBaselines.choose")}</option>
                                          <option value="local">{ui("common.keepMine")}</option>
                                          <option value="upstream">{ui("common.takeNew")}</option>
                                        </select>
                                      ) : <span className="text-gray-500">{setting.kind === "local-kept" || setting.kind === "unsupported" ? ui("customBaselines.yours") : ui("common.release")}</span>}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {entry.comparison.counts.unchanged > 0 && <p className="mt-1 text-xs text-gray-500 text-pretty">{ui("common.unchangedUnchangedSettingsAreNot", { unchanged: entry.comparison.counts.unchanged })}</p>}
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {editable && (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={busy || !pending} onClick={() => void run(() => resolveRebase(tenant, rebase.id, Object.entries(settings).flatMap(([policyKey, entries]) => Object.entries(entries).map(([settingKey, choice]) => ({ policyKey, settingKey, choice }))), Object.entries(policies).map(([policyKey, choice]) => ({ policyKey, choice }))), ui("customBaselines.decisionsSaved"))}>{ui("customBaselines.saveDecisions")}</Button>
                <Button type="button" disabled={busy || pending || rebase.status !== "ready"} onClick={() => void run(() => applyRebase(tenant, rebase.id), ui("customBaselines.updatedVersionSaved"))}>{ui("customBaselines.saveUpdatedVersion")}</Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void run(() => discardRebase(tenant, rebase.id), ui("customBaselines.discarded"))}>{ui("common.discard")}</Button>
              </div>
            )}
          </section>
        )
      })}
      <section aria-label={ui("customBaselines.deployTheUpdatedVersion")} className={card}>
        <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{ui("customBaselines.3Deploy")}</h3>
        <p className="text-[13px] text-gray-600 dark:text-gray-400 text-pretty">{ui("customBaselines.newPoliciesStartUnassignedBy")}</p>
        {allowed && <Button type="button" variant="outline" disabled={!readyToDeploy || !!active || busy} onClick={onDeploy}>{ui("customBaselines.reviewDeployment")}</Button>}
      </section>
    </div>
  )
}
