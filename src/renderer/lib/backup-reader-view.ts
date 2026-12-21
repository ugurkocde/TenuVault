import { uiKnown, uiLanguage, uiText } from "@desktop/lib/i18n"
import { signInErrorRow } from "../../shared/sign-in-errors"
import type { BackupReaderState, BackupReaderStatus } from "../../shared/ipc"
import { typeForFolder } from "../../shared/intune/registry"
import { readerScriptArguments } from "../../shared/services/manifest"

export const READER_GUIDE_URL = "https://docs.tenuvault.com/backups/backup-reader/"
export const READER_CA_GUIDE_URL = "https://docs.tenuvault.com/security/conditional-access/"

/** Days before expiry from which the Backup Reader card asks for a renewal. */
export const RENEW_DAYS = 30

/** What the Backup Reader card shows for a tenant's state. */
export function readerView(state: BackupReaderState | null, now = Date.now()) {
  const reader = state?.reader ?? null
  const verified = reader?.state === "verified"
  // A renewal waits next to the verified certificate, so both the status and the steps show.
  const waiting = !!reader && (reader.state === "pending" || reader.renewalPending)
  const daysLeft = reader ? Math.ceil((Date.parse(reader.notAfter) - now) / 86_400_000) : null
  // A waiting renewal does not silence the warning: until it is uploaded and verified, the old certificate still expires.
  const expiry = verified && daysLeft !== null && daysLeft <= RENEW_DAYS ? (daysLeft > 0 ? "soon" as const : "expired" as const) : null
  // A renewal or another computer's certificate goes onto the same app registration. The script sets
  // exactly the permissions it is given, so the command asks for the ones the reader has. A first
  // setup asks for the services the tenant backs up.
  const managed = reader?.credential === "managedIdentity"
  const command = managed
    ? `./New-TenuVaultBackupReader.ps1 -ManagedIdentityObjectId ${reader.principalId}${verified ? readerScriptArguments(reader.verifiedRoles ?? []) : state?.setupArguments ?? ""}`
    : verified
    ? `./New-TenuVaultBackupReader.ps1 -CertificatePath <exported .cer> -AppId ${reader.clientId}${readerScriptArguments(reader.verifiedRoles ?? [])}`
    : `./New-TenuVaultBackupReader.ps1 -CertificatePath <exported .cer>${state?.setupArguments ?? ""}`
  const excluded = (reader?.excludedTypes ?? []).map((folder) => typeForFolder(folder)?.label ?? folder)
  return { reader, verified, waiting, managed, daysLeft, expiry, command, excluded, roleChange: roleChangeNotice(reader), storageAccountName: state?.storageAccountName, canAct: !!state?.supported && !!state.available }
}

/**
 * What to tell the admin when the reader's permissions differ from the verified ones, or null. The
 * wording matches readerErrorGuidance, which adds who to ask before verifying.
 */
export function roleChangeNotice(reader: BackupReaderStatus | null): string | null {
  const change = reader?.roleChange
  if (!change) return null
  const added = change.added.join(", ")
  const removed = change.removed.join(", ")
  if (!removed) return uiText("backupReaderView.theBackupReadersMicrosoftGraph", { added })
  if (!added) return uiText("backupReaderView.theBackupReadersMicrosoftGraphPermissionsChanged", { removed })
  return uiText("backupReaderView.theBackupReadersMicrosoftGraphPermissions", { added, removed })
}

/** The left-out types as part of a sentence; a long list names the first three and counts the rest. */
export function excludedSummary(excluded: readonly string[]): string {
  const names = excluded.map((name) => uiKnown(name))
  if (names.length <= 3) return new Intl.ListFormat(uiLanguage(), { type: "conjunction" }).format(names)
  return uiText("backupReaderView.namesAndCountMoreTypes", { names: names.slice(0, 3).join(", "), count: names.length - 3 })
}

/** The storage command an Azure administrator runs for the reader; values the app cannot know stay placeholders. */
export function readerStorageCommand(storageAccountName: string | undefined, clientId: string): string {
  return `./New-TenuVaultStorage.ps1 -AdminGroupId <Intune admin group object ID> -SubscriptionId <subscription ID> -ResourceGroupName <resource group> -StorageAccountName ${storageAccountName ?? "<storage account>"} -BackupReaderAppId ${clientId || "<application ID from the setup script>"}`
}

/** A ready-to-send request for the Entra administrator, so the handoff does not start from a blank message. */
export function readerEntraRequest(command: string, renewal: boolean): string {
  return [
    renewal
      ? uiText("backupReaderView.pleaseUploadTheRenewalCertificate")
      : uiText("backupReaderView.pleaseCreateTheTenuvaultBackup"),
    uiText("backupReaderView.theAttachedCerFileIs"),
    uiText("backupReaderView.runCommandAddIncludedevicecategoriesOr", { command }),
    uiText("backupReaderView.theScriptCreatesASingle"),
    uiText("backupReaderView.detailsAndThePermissionList", { url: READER_GUIDE_URL }),
    uiText("backupReaderView.pleaseSendMeTheApplication"),
  ].join("\n")
}

/** The request for the Entra administrator who assigns the read permissions to a computer's managed identity. */
export function readerIdentityRequest(command: string): string {
  return [
    uiText("backupReaderView.pleaseAssignTheTenuvaultBackup"),
    uiText("backupReaderView.runCommandAddIncludedevicecategoriesOr", { command }),
    uiText("backupReaderView.theScriptAssignsReadOnly"),
    uiText("backupReaderView.detailsAndThePermissionList", { url: READER_GUIDE_URL }),
  ].join("\n")
}

/** A ready-to-send request for the Azure administrator who grants the write-without-delete storage role. */
export function readerAzureRequest(storageCommand: string, storageAccountName: string | undefined): string {
  return [
    storageAccountName
      ? uiText("backupReaderView.pleaseLetTheTenuvaultBackupReader", { storageAccountName })
      : uiText("backupReaderView.pleaseLetTheTenuvaultBackup"),
    uiText("backupReaderView.runCommand", { command: storageCommand }),
    uiText("backupReaderView.itCreatesTheIntuneBackups"),
    uiText("backupReaderView.detailsUrl", { url: READER_GUIDE_URL }),
  ].join("\n")
}

/** The next step and docs page for a Backup Reader error or warning, so a failure is actionable rather than just red. */
export function readerErrorGuidance(message: string): { hint: string; url: string; label: string } {
  const text = message.toLowerCase()
  const guidance = new Set((message.toUpperCase().match(/AADSTS\d+/g) ?? []).map(code => signInErrorRow(code)?.readerGuidance))
  if (text.includes("managed identity") || text.includes("azure arc")) {
    return { hint: uiText("backupReaderView.newPermissionsOfAManaged"), url: `${READER_GUIDE_URL}#use-a-managed-identity`, label: uiText("backupReaderView.openTheManagedIdentitySteps") }
  }
  if (guidance.has("certificate") || text.includes("does not know this certificate")) {
    return { hint: uiText("backupReaderView.theCertificateIsNotOn"), url: `${READER_GUIDE_URL}#troubleshooting`, label: uiText("backupReaderView.openTroubleshooting") }
  }
  if (guidance.has("renewal") || text.includes("certificate has expired")) {
    return { hint: uiText("backupReaderView.renewTheCertificateAboveHave"), url: `${READER_GUIDE_URL}#renew-the-certificate`, label: uiText("backupReaderView.openTheRenewalGuide") }
  }
  if (guidance.has("conditionalAccess") || text.includes("workload identities blocked")) {
    return { hint: uiText("backupReaderView.yourConditionalAccessAdministratorCan"), url: READER_CA_GUIDE_URL, label: uiText("backupReaderView.openTheConditionalAccessGuide") }
  }
  if (text.includes("permissions changed since they were verified")) {
    return { hint: uiText("backupReaderView.askYourEntraAdministratorTo"), url: `${READER_GUIDE_URL}#later-changes-who-to-ask`, label: uiText("backupReaderView.seeWhoToAsk") }
  }
  if (text.includes("beyond read-only backup") || text.includes("missing permissions or their admin consent")) {
    return { hint: uiText("backupReaderView.yourEntraAdministratorResetsThe"), url: `${READER_GUIDE_URL}#set-it-up`, label: uiText("backupReaderView.openTheSetupSteps") }
  }
  if (text.includes("which is all this tenant backs up")) {
    return { hint: uiText("backupReaderView.theReaderWasSetUp"), url: `${READER_GUIDE_URL}#permissions`, label: uiText("backupReaderView.seeThePermissionsPerService") }
  }
  if (text.includes("storage") || text.includes("container") || text.includes("write backups to")) {
    return { hint: uiText("backupReaderView.yourAzureAdministratorRunsThe"), url: "https://docs.tenuvault.com/getting-started/create-storage-account/#optional-let-the-backup-reader-write-backups", label: uiText("backupReaderView.openTheStorageSteps") }
  }
  return { hint: uiText("backupReaderView.waitAFewMinutesAnd"), url: `${READER_GUIDE_URL}#troubleshooting`, label: uiText("backupReaderView.openTroubleshooting") }
}

/**
 * Whether a sign-in prompt looks like a Conditional Access session control ending the session
 * (sign-in frequency or a fresh MFA demand), where pointing at the Backup Reader actually helps.
 * Ordinary first sign-ins and consent prompts get no advertising.
 */
export function suggestsBackupReader(message: string): boolean {
  return (message.toUpperCase().match(/AADSTS\d+/g) ?? []).some(code => signInErrorRow(code)?.suggestReader === true)
}

/**
 * Who a scheduled backup would run as right now. A verified reader whose certificate has expired
 * does not run them (the engine falls back to the admin), so it gets its own state instead of
 * still being named as the identity.
 */
export function scheduledIdentity(reader: BackupReaderStatus | null, now = Date.now()): "reader" | "expired" | "waiting" | "you" {
  if (!reader) return "you"
  if (reader.state !== "verified") return "waiting"
  return Date.parse(reader.notAfter) > now ? "reader" : "expired"
}
