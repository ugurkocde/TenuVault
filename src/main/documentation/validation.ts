import { z } from "zod"
import { frameworks } from "../../shared/frameworks/catalog"
import { isGuid } from "../../shared/security"
import { isBackupName, isFailedItemBackup } from "../../shared/intune/backup-names"
import { INTUNE_TYPES } from "../../shared/intune/registry"

export const tenantSchema = z.string().refine(isGuid).transform(id => id.toLowerCase())
const unique = (ids: string[]) => ids.length === new Set(ids).size
const backup = z.string().max(80).refine(id => isBackupName(id) && !isFailedItemBackup(id))
const enabled = new Set(INTUNE_TYPES.map(type => type.folder))
export const foldersSchema = z.array(z.string().max(100).refine(folder => enabled.has(folder))).min(1).max(enabled.size).refine(unique).optional()
export const documentRequest = z.strictObject({
  tenantId: tenantSchema, backupId: backup, folders: foldersSchema, compareTo: backup.optional(),
}).refine(row => row.compareTo !== row.backupId)

const native = new Set(frameworks.filter(f => f.nativeId && !f.disabledReason && !f.id.startsWith("cis-")).map(f => f.id))
export const evidenceRequest = z.strictObject({
  tenantId: tenantSchema, start: z.iso.date(), end: z.iso.date(), includeActors: z.boolean(),
  frameworks: z.array(z.string().max(100).refine(value => native.has(value))).min(1).max(32).refine(unique),
}).refine(row => row.start <= row.end && Date.parse(row.end) - Date.parse(row.start) < 366 * 86400_000)
export const evidenceBatch = z.array(evidenceRequest).min(1).max(20).refine(rows => unique(rows.map(r => r.tenantId)))
