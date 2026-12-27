import { cloudAuditStatusBlobName, cloudStatusBlobName, parseCloudStatus } from "../../shared/cloud-backup"
import { BACKUP_CONTAINER } from "../../shared/constants"
import { CLOUD_OUTCOME_CONTAINER } from "../../shared/notifications/cloud-outcome"
import { blobPath } from "../../shared/security"
import { assertStorageAccountName } from "../../shared/storage-account"

/** Use only the account authorized for this request. A mismatched link is unknown. */
export function cloudAuditReader(tenant: string, account: string, token: string) {
  return async (linked: string) => {
    if (linked !== account || !/^[a-z0-9]{3,24}$/.test(account)) return null
    assertStorageAccountName(account)
    const signal = AbortSignal.timeout(3000)
    const read = async (container: string, name: string) => {
      const result = await fetch(`https://${account}.blob.core.windows.net/${container}/${blobPath(name)}`, {
        headers: { Authorization: `Bearer ${token}`, "x-ms-version": "2021-12-02", "x-ms-date": new Date().toUTCString() }, signal,
      })
      return result.ok ? result.json() : null
    }
    const status = await read(BACKUP_CONTAINER, cloudStatusBlobName(tenant))
    const receipt = cloudAuditStatusBlobName(status, tenant)
    return parseCloudStatus(status, tenant, receipt ? await read(CLOUD_OUTCOME_CONTAINER, receipt) : undefined)
  }
}
