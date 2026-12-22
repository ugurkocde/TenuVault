import { UiText, uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { SharedSetupNotice, useHostedSetup, waitingForSharedAccess } from "./SharedSetupNotice"
import { useEffect, useRef, useState } from "react"
import { AlertCircle, Check, CheckCircle2, Cloud, Copy, ExternalLink, HardDrive, Loader2, Lock, RefreshCw } from "lucide-react"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { Button } from "~/components/ui/button"
import { Label } from "~/components/ui/label"
import { cn } from "~/lib/utils"
import storageSetupScript from "../../../resources/New-TenuVaultStorage.ps1?raw"
import { TENUVAULT_CLIENT_ID } from "../../shared/tenant-connection"
import { AZURE_STORAGE_PACKS } from "../../shared/services/permission-packs"
import { TenuVaultConsent } from "./TenuVaultConsent"
import { bridge } from "../lib/bridge"
import { useTenantPlan } from "../lib/license"
import { useBackupSettings, useLocalInventoryProblems } from "../lib/local-inventory"
import { setupScriptWithHeader } from "../lib/script-header"
import { listStorageAccounts, type AzureStorageAccount, type StorageChoice } from "../lib/storage"
import { UnreadableBackupsNotice } from "./UnreadableBackupsNotice"
import { PlanBadge, UpgradeNote } from "./UpgradeNote"

const STORAGE_GUIDE_URL = "https://docs.tenuvault.com/getting-started/create-storage-account/"

/** The in-progress selection, so a caller that unmounts the chooser can restore it later. */
export interface StorageChooserDraft {
  kind: StorageChoice["kind"]
  selectedAccount: string
  verifiedAccount: string
}

interface StorageChooserProps {
  tenantId: string
  clientId: string
  wizardId?: string
  onboarding?: boolean
  communityOnly?: boolean
  initial?: StorageChoice
  savedAzure?: Extract<StorageChoice, { kind: "azure" }>
  /** A draft captured from an earlier mount of this chooser; wins over initial. */
  initialDraft?: StorageChooserDraft
  /** Called with a verified choice, or null while the choice is incomplete or unverified. */
  onChange: (choice: StorageChoice | null) => void
  /** Called whenever the in-progress selection changes. */
  onDraftChange?: (draft: StorageChooserDraft) => void
  /** Called with what still keeps the choice incomplete, such as an unconfirmed storage account, or null. */
  onBlockerChange?: (blocker: string | null) => void
}

/** What still keeps an Azure storage choice incomplete, in the order the admin has to fix it, or null. */
export function azureStorageBlocker(state: {
  community: boolean
  accountsLoaded: boolean
  accountCount: number
  selected: boolean
  verified: boolean
  autoVerify?: boolean
}): string | null {
  if (state.community) return uiText("onboarding.azureStorageNeedsProOr")
  if (!state.accountsLoaded) return uiText("onboarding.loadingYourStorageAccounts")
  if (state.accountCount === 0) return uiText("onboarding.toContinueAskAnAzure")
  if (!state.selected) return uiText("onboarding.toContinueChooseAStorage")
  if (!state.verified) return state.autoVerify ? uiText("onboarding.azureAccessMustBeConfirmed") : uiText("onboarding.toContinueSelectCheckAccess")
  return null
}

/**
 * Lets the admin keep backups encrypted on this device or in their own Azure storage account. The
 * Azure choice is complete once access is confirmed: Azure encrypts the backups at rest and the
 * account's role assignments decide who reads them, so no recovery key is involved.
 */
export function StorageChooser(props: StorageChooserProps) {
  const ui = useUiText()
  const state = useHostedSetup(props.onboarding ? undefined : props.tenantId)
  const waiting = waitingForSharedAccess(state)
  const checking = !props.onboarding && !!props.tenantId && !!bridge.hostedSettings && !waiting && !state?.alternate && (!state || state.phase === "syncing")
  const { onChange } = props
  useEffect(() => { if (waiting || checking) onChange(null) }, [waiting, checking, onChange])
  return <>
    <SharedSetupNotice state={state} tenantId={props.tenantId} />
    {checking && <p role="status" aria-live="polite" className="text-sm text-muted-foreground">{ui("common.checkingForASharedBackup")}</p>}
    {!waiting && !checking && <StorageOptions {...props} />}
  </>
}

function StorageOptions({ tenantId, clientId, wizardId, onboarding = false, communityOnly, initial, savedAzure, initialDraft, onChange, onDraftChange, onBlockerChange }: StorageChooserProps) {
  const ui = useUiText()
  const [kind, setKind] = useState<StorageChoice["kind"]>(initialDraft?.kind ?? initial?.kind ?? "local")
  const [settingsFailed, setSettingsFailed] = useState(false)
  const [settings, setSettings] = useBackupSettings(() => setSettingsFailed(true))
  const [accounts, setAccounts] = useState<AzureStorageAccount[] | null>(null)
  const [loadError, setLoadError] = useState("")
  const [selected, setSelected] = useState(initialDraft?.selectedAccount ?? (initial?.kind === "azure" ? initial.storageAccountName : ""))
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const [verifying, setVerifying] = useState(false)
  // The account name access was confirmed for, so a check that resolves after the
  // selection moved can never mark the newly selected account as confirmed.
  const [verifiedFor, setVerifiedFor] = useState(initialDraft?.verifiedAccount ?? "")
  const savedSelected = Boolean(savedAzure && selected === savedAzure.storageAccountName)
  const verified = savedSelected || (verifiedFor !== "" && verifiedFor === selected)
  const [verifyError, setVerifyError] = useState("")
  const [verifyAttempt, setVerifyAttempt] = useState(0)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const sharedApp = clientId.toLowerCase() === TENUVAULT_CLIENT_ID
  const [azureConsentVerified, setAzureConsentVerified] = useState(false)
  const needsAzureConsent = sharedApp && !azureConsentVerified
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState("")
  // Community keeps backups on this device; Azure storage is a paid feature.
  const community = useTenantPlan(tenantId) === "community" || !!communityOnly

  const inventory = useLocalInventoryProblems(settings, [tenantId])
  const affected = inventory.affected.length > 0
  const localBlocked = onboarding && (!settings || inventory.checking || !!inventory.failed || affected)
  const retryFolder = () => {
    if (settings) return setSettings({ ...settings })
    setSettingsFailed(false)
    void bridge.backups.settings().then(setSettings, () => setSettingsFailed(true))
  }

  useEffect(() => {
    if (kind !== "azure" || accounts || community || savedSelected || needsAzureConsent) return
    let active = true
    const discovery = sharedApp ? bridge.backups.discoverAzureStorage(tenantId, wizardId) : listStorageAccounts(tenantId, clientId)
    discovery
      .then((list) => {
        if (!active) return
        setAccounts(list)
        if (selectedRef.current && !list.some((a) => a.name === selectedRef.current)) {
          setSelected("")
          setVerifiedFor("")
          setVerifyError("")
        }
      })
      .catch((error: unknown) => {
        if (active) setLoadError(error instanceof Error ? error.message : String(error))
      })
    return () => { active = false }
  }, [kind, accounts, tenantId, clientId, wizardId, community, savedSelected, loadAttempt, needsAzureConsent, sharedApp])

  useEffect(() => {
    onDraftChange?.({ kind, selectedAccount: selected, verifiedAccount: verifiedFor })
    // onDraftChange is a callback prop; re-running on its identity would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, selected, verifiedFor])

  useEffect(() => {
    if (kind === "local") return onChange(localBlocked ? null : { kind: "local" })
    if (savedSelected && savedAzure) return onChange(savedAzure)
    if (community) return onChange(null)
    const account = accounts?.find((a) => a.name === selected)
    onChange(
      account && verified
        ? { kind: "azure", storageAccountName: account.name, subscriptionId: account.subscriptionId, resourceGroupName: account.resourceGroup, location: account.location }
        : null,
    )
    // onChange is a callback prop; re-running on its identity would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, localBlocked, selected, verified, accounts, community, savedSelected, savedAzure?.storageAccountName, savedAzure?.subscriptionId, savedAzure?.resourceGroupName, savedAzure?.location])

  const blocker = kind === "local" || savedSelected ? null : !community && needsAzureConsent ? ui("onboarding.reviewTheAzurePermissionPacks") : azureStorageBlocker({
    community,
    accountsLoaded: Boolean(accounts),
    accountCount: accounts?.length ?? 0,
    selected: Boolean(selected),
    verified,
    autoVerify: onboarding,
  })
  const blockerListener = useRef(onBlockerChange)
  blockerListener.current = onBlockerChange
  useEffect(() => { blockerListener.current?.(blocker) }, [blocker])

  const refreshAccounts = () => {
    setLoadError("")
    setVerifyError("")
    setAccounts(null)
    // After a failed load accounts is already null, so only the new attempt retriggers the loader.
    setLoadAttempt((attempt) => attempt + 1)
  }

  const copyStorageInstructions = async () => {
    setCopyError("")
    try {
      await navigator.clipboard.writeText(
        setupScriptWithHeader([ui("settings.scriptBackupStorageSetup"), ui("common.scriptGuide", { url: STORAGE_GUIDE_URL }), ui("common.scriptSaveBelow", { script: "New-TenuVaultStorage.ps1" })], storageSetupScript),
      )
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (error) {
      setCopyError(error instanceof Error ? error.message : String(error))
    }
  }

  const verify = async () => {
    const accountName = selected
    setVerifying(true)
    setVerifyError("")
    try {
      await (sharedApp
        ? bridge.backups.verifyAzureStorage(tenantId, clientId, accountName, wizardId)
        : bridge.backups.verifyAzureStorage(tenantId, clientId, accountName))
      setVerifiedFor(accountName)
    } catch (error) {
      if (selectedRef.current === accountName) {
        setVerifyError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setVerifying(false)
    }
  }

  useEffect(() => {
    if (!onboarding || kind !== "azure" || community || savedSelected || !accounts?.some(account => account.name === selected)) return
    let current = true
    setVerifying(true)
    setVerifyError("")
    setVerifiedFor("")
    const check = sharedApp
      ? bridge.backups.verifyAzureStorage(tenantId, clientId, selected, wizardId)
      : bridge.backups.verifyAzureStorage(tenantId, clientId, selected)
    void check.then(() => {
      if (current) setVerifiedFor(selected)
    }).catch((error: unknown) => {
      if (current) setVerifyError(error instanceof Error ? error.message : String(error))
    }).finally(() => { if (current) setVerifying(false) })
    return () => { current = false }
  }, [onboarding, kind, community, savedSelected, accounts, selected, tenantId, clientId, wizardId, sharedApp, verifyAttempt])

  const option = (value: StorageChoice["kind"], icon: React.ReactNode, title: string, description: string, locked = false) => (
    <button
      type="button"
      onClick={() => { setKind(value); if (value === "azure" && savedAzure) setSelected(savedAzure.storageAccountName) }}
      disabled={locked}
      className={cn(
        "flex w-full items-start gap-4 text-left transition-colors",
        onboarding ? "rounded-2xl px-4 py-3" : "rounded-3xl border-2 p-5",
        kind === value && !onboarding && "border-blue-500 bg-blue-50/60",
        kind !== value && (onboarding ? "hover:bg-secondary/60" : "border-transparent bg-gray-50 hover:bg-gray-100"),
        locked && "cursor-not-allowed opacity-60 hover:bg-gray-50",
      )}
      aria-pressed={kind === value}
    >
      <span className={cn("flex size-10 flex-shrink-0 items-center justify-center rounded-full", kind === value && !onboarding ? "bg-primary text-primary-foreground" : "bg-secondary text-foreground")}>{icon}</span>
      <span>
        <span className="flex items-center gap-2 font-medium text-gray-900">{title}{locked && <PlanBadge feature="azureStorage" />}</span>
        <span className="mt-0.5 block text-sm text-gray-600">{description}</span>
      </span>
      {onboarding && kind === value && <Check className="ml-auto size-4 shrink-0 text-foreground" aria-hidden="true" />}
    </button>
  )

  return (
    <div className="space-y-3">
      <div className={cn(onboarding ? "rounded-2xl border" : "space-y-3", onboarding && (kind === "local" ? "border-muted-foreground bg-secondary/60" : "border-border"))}>
        {option(
          "local",
          <HardDrive className="h-5 w-5" />,
          ui("onboarding.thisDeviceEncrypted"),
          onboarding ? ui("onboarding.keepBackupsOnThisComputer") : ui("onboarding.tenuvaultSavesBackupFilesIn"),
        )}
        {kind === "local" && settings && (
          <div className={cn("space-y-1 text-xs text-gray-600", onboarding ? (affected ? "px-4 pb-3" : "px-4 pb-4") : "ml-14 rounded-2xl bg-gray-50 px-4 py-3")}>
            <div className="flex items-start gap-2">
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-all">
                <UiText id="onboarding.folderLocalFolder" values={{ localFolder: settings.localFolder }} components={{ span: <span className="font-mono text-gray-800" /> }} />
              </span>
            </div>
            {!onboarding && <p>{ui("onboarding.changeTheFolderOrSave")}</p>}
            {inventory.checking && !affected && (
              <p className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {ui("onboarding.checkingThisTenantsBackupsIn")}</p>
            )}
          </div>
        )}
        {kind === "local" && onboarding && ((!settings && settingsFailed) || inventory.failed) && (
          <p role="alert" className="px-4 pb-4 text-sm">
            <UiText id="onboarding.couldNotCheckTheBackup" components={{ button: <button type="button" className="underline" onClick={retryFolder} /> }} />
          </p>
        )}
        {kind === "local" && affected && (
          <div className={onboarding ? "px-4 pb-4" : "ml-14"}>
            <UnreadableBackupsNotice settings={settings} affected={affected} checking={inventory.checking} onChange={setSettings} onRetry={onboarding ? retryFolder : undefined} />
          </div>
        )}
      </div>
      <div className={cn(onboarding ? "rounded-2xl border" : "space-y-3", onboarding && (kind === "azure" ? "border-muted-foreground bg-secondary/60" : "border-border"))}>
        {option(
          "azure",
          <Cloud className="h-5 w-5" />,
          ui("onboarding.yourAzureStorageAccount"),
          onboarding ? ui("onboarding.keepBackupsInYourOwn") : ui("onboarding.backupsGoToYourOwn"),
          community && !savedAzure,
        )}
        {kind === "azure" && savedAzure && (
          <div className={cn("space-y-2", onboarding ? "px-4 pb-4" : "ml-14")}>
            {savedSelected && <p className="text-sm text-gray-600">{ui("onboarding.usingSavedAzureStorageStorage", { storageAccountName: savedAzure.storageAccountName })}{" "}{community && ui("onboarding.newBackupsArePausedUntil")}</p>}
            {!savedSelected && <Button variant="outline" onClick={() => setSelected(savedAzure.storageAccountName)}>{ui("onboarding.useSavedAzureStorage")}</Button>}
            {savedSelected && !community && <Button variant="outline" onClick={() => setSelected("")}>{ui("onboarding.chooseAnotherAzureAccount")}</Button>}
          </div>
        )}
        {!onboarding && community && <UpgradeNote feature="azureStorage" />}
        {kind === "azure" && !community && !savedSelected && (
          <div className={cn("space-y-3", onboarding ? "px-4 pb-4" : "ml-14")}>
            {sharedApp && (needsAzureConsent || loadError || verifyError) && (
              <TenuVaultConsent tenantId={tenantId} plan={{ packs: AZURE_STORAGE_PACKS }} active storage={{ wizardId, onVerified: () => {
                setAzureConsentVerified(true)
                refreshAccounts()
              } }} />
            )}
            {!needsAzureConsent && !accounts && !loadError && (
              <p className="flex items-center gap-2 text-sm text-gray-600">
                <Loader2 className="h-4 w-4 animate-spin" /> {ui("onboarding.loadingYourStorageAccounts")}
              </p>
            )}
            {loadError && (
              <>
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription>{uiKnown(loadError)}</AlertDescription>
                </Alert>
                <Button type="button" variant="outline" size="sm" onClick={refreshAccounts}>
                  <RefreshCw className="mr-2 h-4 w-4" /> {ui("common.refresh")}
                </Button>
              </>
            )}
            {accounts && accounts.length === 0 && (
              <div className="space-y-3">
                <p className="text-sm text-gray-600">{ui("onboarding.noStorageAccountsFoundThat")}</p>
                <div className={cn("space-y-2 rounded-2xl px-4 py-3 text-sm text-gray-700", onboarding ? "bg-secondary/60" : "bg-blue-50/60")}>
                  <p className="font-medium text-gray-900">{ui("onboarding.noStorageAccountYet")}</p>
                  <p>
                    {ui("onboarding.sendYourAzureAdministratorThe")}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={() => void copyStorageInstructions()}>
                      {copied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
                      {copied ? ui("common.copied") : ui("onboarding.copySetupInstructionsForYour")}
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(STORAGE_GUIDE_URL)}>
                      <ExternalLink className="mr-2 h-4 w-4" /> {ui("onboarding.storageSetupGuide")}
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={refreshAccounts}>
                      <RefreshCw className="mr-2 h-4 w-4" /> {ui("common.refresh")}
                    </Button>
                  </div>
                  {copyError && <p role="alert" className="text-sm text-red-700">{uiKnown(copyError)}</p>}
                </div>
              </div>
            )}
            {accounts && accounts.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="storage-account">{ui("common.storageAccount")}</Label>
                  <Button type="button" variant="ghost" size="sm" onClick={refreshAccounts}>
                    <RefreshCw className="mr-2 h-4 w-4" /> {ui("common.refresh")}
                  </Button>
                </div>
                <div className="flex gap-2">
                  <select
                    id="storage-account"
                    className={cn("h-10 min-w-0 flex-1 rounded-full border px-4 text-sm", onboarding ? "border-border bg-background" : "border-gray-300 bg-white")}
                    value={selected}
                    onChange={(e) => {
                      setSelected(e.target.value)
                      if (onboarding) { setVerifiedFor(""); setVerifying(false) }
                      setVerifyError("")
                    }}
                  >
                    <option value="">{ui("onboarding.chooseAStorageAccount")}</option>
                    {accounts.map((a) => (
                      <option key={`${a.subscriptionId}/${a.name}`} value={a.name}>
                        {a.name} ({a.resourceGroup}, {a.location})
                      </option>
                    ))}
                  </select>
                  {!onboarding && <Button type="button" variant="outline" className="shrink-0" onClick={() => void verify()} disabled={!selected || verifying || verified}>
                    {verifying ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : verified ? <CheckCircle2 className="mr-2 h-4 w-4 text-green-600" /> : null}
                    {verified ? ui("onboarding.accessConfirmed") : ui("onboarding.checkAccess")}
                  </Button>}
                </div>
                {onboarding && selected && (verifying || verified) && <p role="status" className={cn("text-sm", verified ? "text-green-700 dark:text-green-400" : "text-muted-foreground")}>{verifying ? ui("onboarding.checkingAccess") : ui("onboarding.accessConfirmed")}</p>}
                <p className="text-xs text-gray-500">{onboarding ? ui("onboarding.tenuvaultWritesAndRemovesA") : ui("onboarding.tenuvaultWritesATestFile")}</p>
              </div>
            )}
            {verifyError && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{uiKnown(verifyError)}</AlertDescription>
                {onboarding && <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => setVerifyAttempt(attempt => attempt + 1)}>{ui("common.tryAgain")}</Button>}
              </Alert>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
