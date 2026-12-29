/**
 * Placeholder written into the `clientSecret` field of desktop tenant profiles.
 *
 * The shared API route code expects `tenantId`, `appId` and `clientSecret` and
 * requests tokens with the client credentials grant. In the desktop app there is
 * no secret: the main process intercepts those token requests and answers them
 * with a delegated token for the signed-in admin (see main/api/fetch-bridge.ts).
 */
export const DELEGATED_CLIENT_SECRET = "tenuvault-desktop-delegated-auth"

/** Origin the shared route code uses when it calls its own API (for example audit logging). */
export const INTERNAL_API_ORIGIN = "http://tenuvault.internal"

/** Azure resources the shared route code requests tokens for. */
export const RESOURCE_SCOPES = {
  graph: "https://graph.microsoft.com/.default",
  management: "https://management.azure.com/.default",
  storage: "https://storage.azure.com/.default",
} as const

export const DOCS_URL = "https://docs.tenuvault.com/getting-started/app-registration/"

export const DOCS_HOME_URL = "https://docs.tenuvault.com/"

export const TERMS_URL = "https://tenuvault.com/terms"

/** Email support is part of the paid plans; Community users open a GitHub issue instead. */
export const SUPPORT_EMAIL = "support@tenuvault.com"
export const TRIAL_USED_MESSAGE = "This tenant already had a Pro trial. Buy Pro to continue, or write to support@tenuvault.com for a quote or an invoice."
/** Quotes, purchase orders and invoices for Enterprise buyers who cannot pay by card. */
export const INVOICE_REQUEST_EMAIL = SUPPORT_EMAIL
export const INVOICE_REQUEST_URL = `mailto:${INVOICE_REQUEST_EMAIL}?subject=${encodeURIComponent("TenuVault Enterprise invoice or quote request")}`

export const GITHUB_ISSUES_URL = "https://github.com/ugurkocde/TenuVault/issues/new"

/** Prefix of the storage account name used for tenants whose backups stay on this device. */
export const LOCAL_STORAGE_PREFIX = "tvlocal-"

export function localStorageAccountName(tenantId: string): string {
  return `${LOCAL_STORAGE_PREFIX}${tenantId.toLowerCase()}`
}

/** Blob container that holds backups and that all backup routes read. */
export const BACKUP_CONTAINER = "intune-backups"

/**
 * Largest single backup file TenuVault reads, such as metadata.json or one
 * file of a backup download, in bytes. Defined here so every caller uses the
 * same value.
 */
export const MAX_BACKUP_ARCHIVE_BYTES = 32 * 1024 * 1024

/**
 * Largest total size of the files in one backup archive, in bytes. Backup
 * downloads are built in memory, and imports refuse larger archives, so both
 * paths share this bound. It fits a tenant with about 50,000 Autopilot devices.
 */
export const MAX_BACKUP_ARCHIVE_TOTAL_BYTES = 128 * 1024 * 1024

/**
 * Most files in one backup archive, matching the import bound. A ZIP without
 * ZIP64 holds at most 65,535 entries, and imports read only that format.
 */
export const MAX_BACKUP_ARCHIVE_FILES = 60000

/** Encrypted ownership evidence for abandoned folders, excluded from exported archives. */
export const BACKUP_FORMAT_VERSION = 2
export const BACKUP_ASSIGNED_GROUPS_FILE = "assigned-groups.json"
export const BACKUP_OWNER_FILE = ".tenuvault-owner.json"
/** A split run's own record, created once when storage refuses replacing its early ordinary manifest. */
export const BACKUP_RUN_RECORD_FILE = "run-status.json"
// Two create-only records work with immutable containers and a Backup Reader
// that may create blobs but cannot delete or replace them.
export const COPY_HOLD = "secondary-pending.json"
export const COPY_READY = "secondary-staged.json"
/** Marks a download whose save dialog was cancelled, so no archive was written. */
export const DOWNLOAD_CANCELLED_HEADER = "x-tenuvault-download-cancelled"

/** How a backup the user cancelled begins its error, also in manifests that recorded it as Failed. */
export const BACKUP_CANCELLED_MESSAGE = "Backup cancelled by you."

export const LICENSE_INSTALL_LIMIT = "This tenant already has 5 active installations. Deactivate one in the app or the customer portal."
export const ORGANIZATION_LICENSE_MESSAGE = "This tenant already has an organization license."
export const ORGANIZATION_LICENSE_GUIDANCE = 'This tenant has an organization license shared through another app registration than the one this sign-in used. This sign-in cannot use that license, and no trial can start. To use the license, remove the tenant from TenuVault and connect it again through that app registration. Choose "I already have an app registration" on the Connect step and enter its client ID, which an Entra administrator can find under App registrations.'
/** The same for a tenant that is being set up: it is not saved yet, so there is nothing to remove. */
export const ORGANIZATION_LICENSE_SETUP_GUIDANCE = 'This tenant has an organization license shared through another app registration than the one this sign-in used. This sign-in cannot use that license, and no trial can start. To use the license, connect the tenant through that app registration instead: select Previous until you are on the Connect step, choose "I already have an app registration" and enter its client ID, which an Entra administrator can find under App registrations.'
