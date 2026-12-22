import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { trialName } from "../../shared/trial-notices"
import { useHostedSetup } from "../components/SharedSetupNotice"
import { ServiceBackupNotice } from "../components/ServiceBackupNotice"
import { useEffect, useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import { AlertCircle, ArrowUpRight, BadgeCheck, CalendarClock, CheckCircle2, Database, KeyRound, Play, Plus } from "lucide-react"
import { useBackupProgress } from "~/contexts/BackupProgressContext"
import { useSelectedTenant, useTenants, type Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Chip, Fact, RoundIconButton, Tile, TileLabel } from "~/components/dashboard/tiles"
import { storageLabel } from "~/lib/storage-label"
import type { SignedInAccount } from "../../shared/ipc"
import { backupTarget, trackBackup } from "../lib/backups"
import { RunBackupDialog } from "../components/RunBackupDialog"
import { UnreadableBackupsNotice } from "../components/UnreadableBackupsNotice"
import { RecoveryKeyNotice } from "../components/RecoveryKeyNotice"
import { bridge } from "../lib/bridge"
import { formatDate, planName, tenantPlanName, tenantLicense, tenantPlan, useLicense } from "../lib/license"
import { localTenantIds, useBackupSettings, useLocalInventoryProblems } from "../lib/local-inventory"
import { describeSchedule, formatWhen, useSchedules } from "../lib/schedules"
import { toast } from "../lib/toast"

function RetentionNotice({ tenantId }: { tenantId: string }) {
  const review = useHostedSetup(tenantId)?.retentionReview
  if (!review) return null
  return <p role="status" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
    <UiText id="overview.aShorterRetentionPeriodIs" components={{ a: <Link className="font-medium underline underline-offset-2" to={`/portal/settings?section=transfer&tenant=${tenantId}#hosted-settings`} /> }} />
  </p>
}

/** All connected tenants at a glance: sign-in, license, storage, schedule and last backup. */
export default function OverviewPage() {
  const ui = useUiText()
  const tenants = useTenants()
  const { schedules, error: schedulesError, loading: schedulesLoading } = useSchedules()
  const { status } = useLicense()
  const { setSelectedTenantId } = useSelectedTenant()
  const { addJob } = useBackupProgress()
  const navigate = useNavigate()
  const [accounts, setAccounts] = useState<SignedInAccount[]>([])
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [backingUp, setBackingUp] = useState<Tenant | null>(null)
  const [backupSettings, setBackupSettings] = useBackupSettings((error) => toast(String(error), "error"))

  const loadAccounts = () => {
    setAccountsError(null)
    bridge.auth.accounts().then(setAccounts, (error: unknown) => setAccountsError(error instanceof Error ? error.message : String(error)))
  }
  useEffect(loadAccounts, [])
  // A shared folder can hold tenants another device backs up with its own key; only this device's tenants matter.
  const inventory = useLocalInventoryProblems(backupSettings, localTenantIds(tenants))

  const open = (tenant: Tenant, path = "/portal/dashboard") => {
    setSelectedTenantId(tenant.id)
    void navigate(path)
  }

  const backUp = (tenant: Tenant) => {
    try {
      backupTarget(tenant)
      setBackingUp(tenant)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  const tenantIds = tenants.map((t) => t.credentials?.tenantId?.toLowerCase() ?? "")
  // A failed read leaves its count unknown, never zero.
  const signedInCount = accountsError ? null : tenantIds.filter((id) => accounts.some((a) => a.tenantId === id)).length
  const licensedCount = tenantIds.filter((id) => tenantPlan(tenantLicense(status, id))).length
  const runningCount = tenantIds.filter(id => schedules.some(s => s.tenantId === id && s.enabled && !s.pausedReason && !s.lastSkipped)).length
  const paused = tenants.filter(tenant => schedules.some(s => s.tenantId === tenant.credentials?.tenantId?.toLowerCase() &&
    (s.lastSkipped || (s.enabled && s.pausedReason))))
  const openSchedule = (tenant: Tenant) => open(tenant, "/portal/backup?tab=schedule")

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 p-6 lg:p-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-4xl font-light tracking-tight text-gray-900">{ui("common.allTenants")}</h1>
          <p className="mt-2 text-sm text-gray-600">
            {ui("overview.countTenantsConnectedOnThis", { count: tenants.length })}
          </p>
        </div>
        <Button className="bg-blue-600 text-white hover:bg-blue-700" onClick={() => void navigate("/portal/onboarding")}>
          <Plus className="h-4 w-4" /> {ui("common.connectATenant")}
        </Button>
      </div>

      {accountsError && (
        <div className="flex flex-wrap items-center gap-3 rounded-3xl bg-red-50 px-5 py-4">
          <p role="alert" className="text-sm text-red-700">{ui("overview.couldNotLoadWhoIs", { error: uiKnown(accountsError) })}</p>
          <Button variant="outline" size="sm" onClick={loadAccounts}>{ui("common.tryAgain")}</Button>
        </div>
      )}
      <UnreadableBackupsNotice settings={backupSettings} affected={inventory.affected.length > 0} checking={inventory.checking} onChange={setBackupSettings} />
      <RecoveryKeyNotice settings={backupSettings} />

      {/* Summary row: counts from the tenant list, sign-ins, license state and schedules */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Tile focal className="justify-between">
          <p className="text-sm text-white/70">{ui("overview.tenantsConnected")}</p>
          <div>
            <p className="mt-3 text-4xl font-light tabular-nums">{tenants.length}</p>
            {status?.plan && status.tenantLimit !== null && (
              <p className="mt-1 text-sm text-white/70">{ui("overview.planCoversCountTenants", { count: status.tenantLimit, plan: status.trial ? uiKnown(trialName(status.plan, true)) : planName(status.plan) })}</p>
            )}
          </div>
        </Tile>
        {([
          [ui("overview.signedIn"), signedInCount],
          [ui("common.licensed"), licensedCount],
        ] as Array<[string, number | null]>).map(([label, count]) => (
          <Tile key={label} className="justify-between">
            <TileLabel>{label}</TileLabel>
            <p className="mt-3 text-4xl font-light text-gray-900 tabular-nums">
              {count === null ? ui("common.unknown") : <UiText id="overview.countOfTotalConnected" values={{ count, total: tenants.length }} components={{ span: <span className="text-lg text-gray-400" /> }} />}
            </p>
          </Tile>
        ))}
        <Tile className="justify-between">
          <TileLabel>{ui("overview.automaticBackups")}</TileLabel>
          {schedulesError || schedulesLoading ? <p className="mt-3 text-lg">{schedulesError ? ui("common.unknown") : ui("overview.loading")}</p> : (
            <div className="mt-3 text-base text-gray-900">
              <p><UiText id="overview.countRunningSchedules" values={{ count: runningCount }} components={{ span: <span className="text-4xl font-light tabular-nums" /> }} /></p>
              {paused.length === 0 ? <p className="text-gray-500">{ui("overview.0Paused")}</p> : paused.length === 1 ? (
                <button type="button" className="text-amber-700 underline underline-offset-2" onClick={() => openSchedule(paused[0]!)}>{ui("overview.1PausedName", { name: paused[0]!.name })}</button>
              ) : (
                <details>
                  <summary className="cursor-pointer text-amber-700 underline underline-offset-2">{ui("overview.countPaused", { count: paused.length })}</summary>
                  {paused.map(tenant => <button key={tenant.id} type="button" className="block text-left underline" onClick={() => openSchedule(tenant)}>{tenant.name}</button>)}
                </details>
              )}
            </div>
          )}
        </Tile>
      </div>

      <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
        {tenants.map((tenant) => {
          const tenantId = tenant.credentials?.tenantId?.toLowerCase() ?? ""
          const account = accounts.find((a) => a.tenantId === tenantId)
          const schedule = schedules.find((s) => s.tenantId === tenantId)
          const pauseReason = schedule?.lastSkipped?.reason ?? (schedule?.enabled && schedule.pausedReason)
          const failed = schedule?.lastStatus === "Failed"
          const license = tenantLicense(status, tenantId)
          return (
            <Tile key={tenant.id}>
              <div className="flex items-start justify-between gap-3">
                <button type="button" className="group min-w-0 text-left" onClick={() => open(tenant)}>
                  <h2 className="line-clamp-2 break-words text-2xl font-light tracking-tight text-gray-900 group-hover:text-blue-700" title={tenant.name}>{tenant.name}</h2>
                  <p className="truncate text-sm text-gray-500">{tenant.domain || tenantId}</p>
                </button>
                <div className="flex shrink-0 items-center gap-2">
                  {account?.app ? <Chip tone="success">{ui("settings.appSignIn")}</Chip> : account ? <Chip tone="success">{ui("overview.signedIn")}</Chip> : accountsError ? <Chip tone="warning">{ui("overview.signInUnknown")}</Chip> : <Chip tone="warning">{ui("common.notSignedIn")}</Chip>}
                  <RoundIconButton icon={ArrowUpRight} label={ui("overview.openTheDashboardOfTenant", { tenantName: tenant.name })} onClick={() => open(tenant)} />
                </div>
              </div>
              <RetentionNotice tenantId={tenantId} />
              <ServiceBackupNotice tenantId={tenantId} />
              <dl className="mt-6 grid flex-1 grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
                <Fact label={ui("overview.account")}>
                  <span className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 shrink-0 text-gray-400" />
                    {account?.app ? <span className="min-w-0 whitespace-normal break-words">{ui("overview.readOnlyApp")}</span> : account ? <span className="truncate">{account.username}</span> : accountsError ? <span className="text-gray-500">{ui("overview.signInCouldNotBe")}</span> : <span className="text-gray-500">{ui("overview.noAdministratorSignedIn")}</span>}
                  </span>
                </Fact>
                <Fact label={ui("common.license")}>
                  <span className="flex items-center gap-2">
                    {license?.entitled ? (
                      <>
                        <BadgeCheck className="h-4 w-4 shrink-0 text-green-600" />
                        <span className="truncate">
                          {license.trial ? tenantPlanName(license) : license.source === "tenant" ? ui("overview.licensedThroughYourOrganizationPlan", { plan: planName(license.plan) }) : ui("overview.licensedPlan", { plan: planName(license.plan) })}
                        </span>
                      </>
                    ) : license?.plan === "community" ? (
                      <Link to="/license" className="truncate text-gray-700 hover:underline">
                        {ui("common.communityFree")}
                      </Link>
                    ) : license ? (
                      <>
                        <AlertCircle className="h-4 w-4 shrink-0 text-amber-600" />
                        <Link to="/license" className="text-amber-700 hover:underline" title={uiKnown(license.message)}>
                          {ui("common.notLicensed")}
                        </Link>
                      </>
                    ) : (
                      // Only tenants connected by an older version, or whose sign-in is gone:
                      // new tenants are checked when they are added, signed-in ones at start.
                      <>
                        <BadgeCheck className="h-4 w-4 shrink-0 text-gray-400" />
                        <span className="truncate text-gray-500" title={ui("overview.checkedTheNextTimeYou")}>
                          {ui("common.licenseCheckedAtFirstUse")}
                        </span>
                      </>
                    )}
                  </span>
                  {license?.entitled && license.validUntil && (
                    <p className="mt-1 text-xs text-gray-500">{license.trial ? ui("common.trialEndsDate", { date: formatDate(license.validUntil) }) : ui("common.validUntilDate", { date: formatDate(license.validUntil) })}</p>
                  )}
                </Fact>
                <Fact label={ui("common.storage")}>
                  <span className="flex items-center gap-2">
                    <Database className="h-4 w-4 shrink-0 text-gray-400" />
                    <span className="min-w-0 whitespace-normal break-words">{uiKnown(storageLabel(tenant.resources?.storageAccountName))}</span>
                  </span>
                </Fact>
                <Fact label={ui("overview.automaticBackups")} wrap>
                  <span className="flex items-start gap-2">
                    <CalendarClock className="h-4 w-4 shrink-0 text-gray-400" />
                    <span className="min-w-0">
                      {schedulesError ? ui("common.couldNotBeLoaded") : pauseReason ? (
                        <button type="button" className="break-words text-left text-amber-700 hover:underline" onClick={() => openSchedule(tenant)}>{uiKnown(pauseReason)}</button>
                      ) : schedule?.enabled ? (
                        <>
                          <span className="block break-words">{describeSchedule(schedule)}</span>
                          <span className="mt-1 block break-words text-gray-500">{ui("overview.nextNextRunAt", { nextRunAt: formatWhen(schedule.nextRunAt, schedule.fallbackWeekday === undefined ? schedule.timeZone : undefined) })}</span>
                        </>
                      ) : ui("overview.noAutomaticBackups")}
                    </span>
                  </span>
                </Fact>
                <Fact label={ui("common.lastBackup")} wrap className="sm:col-span-2">
                  {failed ? (
                    <div className="space-y-2">
                      <button type="button" className="flex w-full items-start gap-2 text-left text-red-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2" onClick={() => open(tenant, "/portal/backup?tab=schedule")}>
                        <AlertCircle className="h-4 w-4 shrink-0 text-red-600" />
                        <span className="min-w-0 whitespace-normal break-words">
                          {schedule.lastAttemptAt ? ui("common.lastAutomaticBackupAttemptFailedWhen", { when: formatWhen(schedule.lastAttemptAt) }) : ui("common.lastAutomaticBackupAttemptFailed")}
                        </span>
                      </button>
                      <Chip tone="danger">{ui("overview.actionRequired")}</Chip>
                    </div>
                  ) : (
                    <span className="flex items-start gap-2">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-gray-400" />
                      <span className="min-w-0 whitespace-normal break-words">
                        {schedule?.lastAttemptAt
                          ? schedule.lastStatus === "Cancelled"
                            ? ui("common.lastAutomaticBackupCancelledWhen", { when: formatWhen(schedule.lastAttemptAt) })
                            : ui("common.lastAutomaticBackupWhen", { when: formatWhen(schedule.lastAttemptAt) })
                          : tenant.lastBackup
                            ? ui("overview.lastBackupLastBackup", { lastBackup: formatWhen(tenant.lastBackup) })
                            : ui("common.noBackupsYet")}
                      </span>
                    </span>
                  )}
                </Fact>
              </dl>
              <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-5">
                {!account && (
                  <Button size="sm" className="bg-blue-600 text-white hover:bg-blue-700" onClick={() => open(tenant, "/portal/settings?section=signin")}>
                    {ui("common.signIn")}
                  </Button>
                )}
                {account && !tenantPlan(license) && (
                  <Button size="sm" className="bg-blue-600 text-white hover:bg-blue-700" onClick={() => open(tenant, "/license")}>
                    {ui("common.checkLicense")}
                  </Button>
                )}
                <Button size="sm" onClick={() => backUp(tenant)} disabled={!account || !tenantPlan(license)}>
                  <Play className="h-4 w-4" />
                  {ui("common.backUpNow")}
                </Button>
                <div className="ml-auto flex items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => open(tenant, "/portal/backup")}>
                    {ui("common.backups")}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => open(tenant, "/portal/drift")}>
                    {ui("common.drift")}
                  </Button>
                </div>
              </div>
            </Tile>
          )
        })}
      </div>
      <RunBackupDialog
        open={backingUp !== null}
        onOpenChange={(next) => !next && setBackingUp(null)}
        tenant={backingUp ? backupTarget(backingUp) : null}
        onStarted={(jobId, status) => {
          if (!backingUp) return
          trackBackup(backingUp, jobId, addJob, { status })
          toast(ui("overview.backupOfTenantNameStarted", { tenantName: backingUp.name }), "success")
        }}
      />
    </div>
  )
}
