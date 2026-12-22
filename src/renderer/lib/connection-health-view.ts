import { type UiKey, uiEnglish, uiKnown, uiLocale, uiSource, uiText } from "@desktop/lib/i18n"
import { DELEGATED_GRANT_DATES } from "../../shared/app-registration"
import type { ConnectionHealthReport, HealthCause, HealthChange, ReaderHealthState, SignInHealthState, VerifiedHealth } from "../../shared/connection-health/model"
import { knownPermissions } from "../../shared/services/manifest"
import { MODULE_BY_ID } from "../../shared/services/modules"

export const healthDate = (iso: string) => new Date(iso).toLocaleDateString(uiLocale(), { day: "numeric", month: "long", year: "numeric" })

/** A state gives the observed problem, its impact and the next step, without guessing a diagnosis. */
export const SIGN_IN_HEALTH_TEXT: Record<SignInHealthState, UiKey> = {
  healthy: uiSource("connectionHealthView.connectedTokenPermissionsAreAvailable"),
  notChecked: uiSource("connectionHealthView.notCheckedYetBackupAccess"),
  local: uiSource("connectionHealthView.backupsStayOnThisComputer"),
  unknown: uiSource("connectionHealthView.microsoftRefusedTheCheckFor"),
  signInNeeded: uiSource("connectionHealthView.signInNeededBackupsUsing"),
  mfaRequired: uiSource("connectionHealthView.microsoftRequiresMfaOrAnotherChallenge"),
  blockedByConditionalAccess: uiSource("connectionHealthView.conditionalAccessBlockedThisSign"),
  consentMissing: uiSource("connectionHealthView.permissionOrAdminConsentIs"),
  registrationNotFoundInTenant: uiSource("connectionHealthView.appRegistrationNotFoundInThis"),
  registrationMisconfigured: uiSource("connectionHealthView.theAppRegistrationIsNotConfigured"),
  applicationDisabled: uiSource("connectionHealthView.theEnterpriseApplicationIsDisabledBackups"),
  servicePrincipalMissing: uiSource("connectionHealthView.theEnterpriseApplicationIsMissingFrom"),
  notAssigned: uiSource("connectionHealthView.yourAccountIsNotAssigned"),
  accountDisabled: uiSource("connectionHealthView.yourAccountIsDisabledBackups"),
  accountLockedOrBlocked: uiSource("connectionHealthView.yourAccountIsLockedOr"),
  wrongTenantOrAccount: uiSource("connectionHealthView.theTenantOrAccountDoes"),
  throttled: uiSource("connectionHealthView.microsoftAskedTenuvaultToSlowDown"),
  unreachable: uiSource("connectionHealthView.microsoftDidNotAnswerTheCheck"),
}

/** A storage token does not prove the account can write blobs in the selected storage account. */
export const STORAGE_HEALTH_TEXT: Record<SignInHealthState, UiKey> = {
  healthy: uiSource("connectionHealthView.storageTokenAcquiredThisDoes"),
  local: uiSource("connectionHealthView.backupsStayOnThisComputerNo"),
  notChecked: uiSource("connectionHealthView.storageTokenNotCheckedYet"),
  unknown: uiSource("connectionHealthView.microsoftRefusedTheStorageToken"),
  signInNeeded: uiSource("connectionHealthView.storageSignInNeededBackups"),
  mfaRequired: uiSource("connectionHealthView.microsoftRequiresMfaOrAnother"),
  blockedByConditionalAccess: uiSource("connectionHealthView.conditionalAccessBlockedTheStorage"),
  consentMissing: uiSource("connectionHealthView.permissionOrAdminConsentFor"),
  registrationNotFoundInTenant: uiSource("connectionHealthView.appRegistrationNotFoundIn"),
  registrationMisconfigured: uiSource("connectionHealthView.theAppRegistrationIsNot"),
  applicationDisabled: uiSource("connectionHealthView.theEnterpriseApplicationIsDisabled"),
  servicePrincipalMissing: uiSource("connectionHealthView.theEnterpriseApplicationIsMissing"),
  notAssigned: uiSource("connectionHealthView.yourAccountIsNotAssignedTo"),
  accountDisabled: uiSource("connectionHealthView.yourAccountIsDisabledFor"),
  accountLockedOrBlocked: uiSource("connectionHealthView.yourAccountIsLockedOrMicrosoft"),
  wrongTenantOrAccount: uiSource("connectionHealthView.theTenantOrAccountFor"),
  throttled: uiSource("connectionHealthView.microsoftAskedTenuvaultToSlow"),
  unreachable: uiSource("connectionHealthView.microsoftDidNotAnswerTheStorage"),
}

export const READER_HEALTH_TEXT: Record<ReaderHealthState, UiKey> = {
  healthy: uiSource("connectionHealthView.connectedTheBackupReaderIs"),
  notSetUp: uiSource("connectionHealthView.notSetUpScheduledBackups"),
  pending: uiSource("connectionHealthView.waitingForVerificationScheduledBackups"),
  certificateExpiring: uiSource("connectionHealthView.theCertificateExpiresSoonRenew"),
  certificateExpired: uiSource("connectionHealthView.theCertificateExpiredTheBackup"),
  rolesChanged: uiSource("connectionHealthView.theBackupReadersPermissionsChanged"),
  refused: uiSource("connectionHealthView.theBackupReaderWasRefused"),
  throttled: uiSource("connectionHealthView.microsoftAskedTheBackupReader"),
  unreachable: uiSource("connectionHealthView.microsoftDidNotAnswerThe"),
}

export const HEALTH_CAUSE_TEXT: Record<HealthCause, UiKey> = {
  permission: uiSource("connectionHealthView.aRequiredPermissionIsMissing"),
  notVerifiedYet: uiSource("connectionHealthView.permissionsPresentNotVerifiedYet"),
  refusedWithPermission: uiSource("connectionHealthView.microsoftRefusedTheReadAlthough"),
  role: uiSource("connectionHealthView.microsoftReportedAMissingAdmin"),
  license: uiSource("connectionHealthView.microsoftReportedALicenseOr"),
  signedIn: uiSource("connectionHealthView.thisTypeNeedsASigned"),
  reader: uiSource("connectionHealthView.theBackupReaderLeavesThis"),
  notRead: uiSource("connectionHealthView.theLastBackupCouldNot"),
}

export function verificationText(verified: VerifiedHealth): string {
  const reader = verified.mode === "app-only"
  if (verified.state === "noBackup") return uiText("connectionHealthView.notVerifiedByARecent")
  if (verified.state === "verified") {
    if (!verified.at) return reader ? uiText("connectionHealthView.verifiedByTheLastBackupWith") : uiText("connectionHealthView.verifiedByTheLastBackupWithYour")
    const date = healthDate(verified.at)
    return reader ? uiText("connectionHealthView.verifiedByTheLastBackup", { date }) : uiText("connectionHealthView.verifiedByTheLastBackupOn", { date })
  }
  const folders = verified.notVerified.join(", ")
  if (!verified.at) return reader ? uiText("connectionHealthView.theBackupWithTheBackup", { folders }) : uiText("connectionHealthView.theBackupWithYourSign", { folders })
  const date = healthDate(verified.at)
  return reader ? uiText("connectionHealthView.theBackupOnDateWith", { date, folders }) : uiText("connectionHealthView.theBackupOnDateWithYour", { date, folders })
}

export function changeText(change: HealthChange, since: string | null): string {
  const date = since && healthDate(since)
  const service = "service" in change ? MODULE_BY_ID.get(change.service) : undefined
  const area = "area" in change && change.area ? uiKnown(service?.areas.find(a => a.id === change.area)?.label ?? change.area) : undefined
  const label = service ? `${uiKnown(service.label)}${area ? ` / ${area}` : ""}` : ""
  let text: string
  switch (change.kind) {
    case "permissionsAdded": {
      const permissions = change.permissions.join(", ")
      text = date ? uiText("connectionHealthView.addedSinceDatePermissions", { date, permissions }) : uiText("connectionHealthView.addedSinceThePreviousCheck", { permissions })
      break
    }
    case "permissionsRemoved": {
      const permissions = change.permissions.join(", ")
      text = date ? uiText("connectionHealthView.removedSinceDatePermissions", { date, permissions }) : uiText("connectionHealthView.removedSinceThePreviousCheck", { permissions })
      break
    }
    case "registrationReplaced": return change.lacks.length
      ? uiText("connectionHealthView.appRegistrationReplacedPreviousClientId", { clientId: change.previousClientId, permissions: change.lacks.join(", ") })
      : uiText("connectionHealthView.appRegistrationReplacedPreviousClient", { clientId: change.previousClientId })
    case "becameReady":
      text = date
        ? uiText("connectionHealthView.permissionsArrivedForLabelSinceDate", { label, date })
        : uiText("connectionHealthView.permissionsArrivedForLabelSince", { label })
      break
    case "lostAccess": {
      const values = { label, folders: change.folders.join(", "), date: healthDate(change.since) }
      const lost = change.mode === "app-only"
        ? uiText("connectionHealthView.labelTheBackupReaderLost", values)
        : uiText("connectionHealthView.labelYourSignInLost", values)
      return `${lost} ${uiText(HEALTH_CAUSE_TEXT[change.cause])}`
    }
  }
  if (!("earlierSignIn" in change) || !change.earlierSignIn) return text
  const found = change.foundAt
    ? uiText("connectionHealthView.foundUnderAnEarlierSign", { date: healthDate(change.foundAt) })
    : uiText("connectionHealthView.foundUnderAnEarlierSignIn")
  return `${text} ${found}`
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

// The generated commands print this in English; only the request to the administrator is translated.
const CONSENT_FAILURE = uiSource("connectionHealthView.consentMayHaveChangedBecause")

/** Exact manifest permission names from the report; resolve their IDs from Microsoft's service principal in the CLI. */
export function permissionRemediation(report: Pick<ConnectionHealthReport, "tenantId" | "clientId">, missing: readonly string[]) {
  const known = new Set(knownPermissions("delegated")[0]!.permissions)
  const names = [...new Set(missing)].filter(name => known.has(name))
  // Update tenant-wide consent in place so a failed request cannot delete a working grant.
  // Individual consent needs separate administrator review before broadening access.
  const commands = [
    "(",
    "set -euo pipefail",
    `az login --tenant ${quote(report.tenantId)} --allow-no-subscriptions || exit 1`,
    'signedInTenant=$(az account show --query tenantId -o tsv) || exit 1',
    `[ "$(printf '%s' "$signedInTenant" | tr '[:upper:]' '[:lower:]')" = ${quote(report.tenantId.toLowerCase())} ] || { echo "Wrong tenant. No permissions changed." >&2; exit 1; }`,
    'graphId=$(az ad sp show --id 00000003-0000-0000-c000-000000000000 --query id -o tsv) || exit 1',
    '[ -n "$graphId" ] || exit 1',
    `individualGrants=$(az ad app permission list-grants --id ${quote(report.clientId)} --query "[?resourceId=='$graphId' && consentType=='Principal'] | length(@)" -o tsv) || exit 1`,
    '[ "$individualGrants" = "0" ] || { echo "Individual Graph consent exists. Ask your administrator to merge the missing scopes without replacing individual grants." >&2; exit 1; }',
    `existingGrantId=$(az ad app permission list-grants --id ${quote(report.clientId)} --query "[?resourceId=='$graphId' && consentType=='AllPrincipals'].id | [0]" -o tsv) || exit 1`,
    `existingScopes=$(az ad app permission list-grants --id ${quote(report.clientId)} --query "[?resourceId=='$graphId' && consentType=='AllPrincipals'].scope" -o tsv) || exit 1`,
    `declaredScopeIds=$(az ad app show --id ${quote(report.clientId)} --query "requiredResourceAccess[?resourceAppId=='00000003-0000-0000-c000-000000000000'].resourceAccess[] | [?type=='Scope'].id" -o tsv) || exit 1`,
    ...names.map(name => `permissionId=$(az ad sp show --id 00000003-0000-0000-c000-000000000000 --query "oauth2PermissionScopes[?value=='${name}'].id | [0]" -o tsv) || exit 1\n[ -n "$permissionId" ] || exit 1\nif ! printf '%s\\n' "$declaredScopeIds" | grep -Fxi "$permissionId" >/dev/null; then\n  az ad app permission add --id ${quote(report.clientId)} --api 00000003-0000-0000-c000-000000000000 --api-permissions "$permissionId=Scope" || exit 1\nfi`),
    `scopes=$(printf '%s\\n' "$existingScopes" ${quote(names.join(" "))} | tr ' \\t' '\\n' | LC_ALL=C sort -u | sed '/^$/d' | paste -sd ' ' -)`,
    'if [ -n "$existingGrantId" ]; then',
    `  body=$(printf '{"scope":"%s"}' "$scopes") || exit 1`,
    `  az rest --method PATCH --url "https://graph.microsoft.com/beta/oauth2PermissionGrants/$existingGrantId" --headers 'Content-Type=application/json' --body "$body" || { echo ${quote(uiEnglish(CONSENT_FAILURE))} >&2; exit 1; }`,
    'else',
    `  clientObjectId=$(az ad sp show --id ${quote(report.clientId)} --query id -o tsv) || exit 1`,
    '  [ -n "$clientObjectId" ] || exit 1',
    `  body=$(printf '{"clientId":"%s","consentType":"AllPrincipals","resourceId":"%s","scope":"%s","startTime":"${DELEGATED_GRANT_DATES.startTime}","expiryTime":"${DELEGATED_GRANT_DATES.expiryTime}"}' "$clientObjectId" "$graphId" "$scopes") || exit 1`,
    `  az rest --method POST --url https://graph.microsoft.com/beta/oauth2PermissionGrants --headers 'Content-Type=application/json' --body "$body" || { echo ${quote(uiEnglish(CONSENT_FAILURE))} >&2; exit 1; }`,
    'fi',
    ")",
  ].join("\n")
  const request = uiText("connectionHealthView.pleaseAddExactlyTheseDelegated", { clientId: report.clientId, tenantId: report.tenantId, names: names.join(", "), consentFailure: uiText(CONSENT_FAILURE) })
  return { names, commands, request }
}
