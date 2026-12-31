import { can, type ChannelStatus } from "../../shared/managed-access"
import type { ManagedStatus } from "../../shared/managed-backup"

/** Apply the caller's permissions to a newly constructed service response. */
export function projectStatus(status: ManagedStatus, channels: () => ChannelStatus[]) {
  const roles = status.mode === "roles"
  const { rights } = status
  if (!roles || can(rights, "config.edit")) status.channels = channels()
  if (roles && !can(rights, "config.edit")) {
    delete status.reader
    delete status.destination
    delete status.copies
    delete status.indexSaved
    if (status.last) delete status.last.staging
    status.secondaryId = null
    status.pending = 0
    status.transferring = false
    if (!can(rights, "schedule.edit", status.workloads)) delete status.policy
    else if (status.policy) status.policy = { ...status.policy, secondaryId: null, additionalId: undefined, thirdId: undefined }
    if (!can(rights, "recovery.key")) status.savedKey = false
  }
  if (roles && !can(rights, "audit.read")) {
    for (const key of ["operations", "actor", "auditInstance", "auditLatest", "auditFailures", "auditGaps", "auditFailure", "auditPending"] as const) delete status[key]
  }
  return status
}
