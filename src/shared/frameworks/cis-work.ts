import { kitLevelForPolicy } from "./cis-flow"
import { record, type BaselinePolicy, type Finding } from "./policies"

export interface CisWork { owner: string; due: string; note: string }
export interface WorkLog { version: 1; entries: Record<string, CisWork> }

/** Pack order, display names and the measured value may change between runs. */
export function workKey(policies: BaselinePolicy[], finding: Finding): string | null {
  const policy = policies[finding.policyIndex]
  const { benchmark, version, level } = policy?.provenance ?? {}
  if (typeof benchmark !== "string" || !benchmark || typeof version !== "string" || !version || !level || !finding.settingId) return null
  return JSON.stringify([benchmark, version, kitLevelForPolicy(policy), finding.settingId])
}

export function validWork(value: unknown): value is CisWork {
  if (!record(value) || typeof value.owner !== "string" || value.owner.length > 200 ||
      typeof value.note !== "string" || value.note.length > 2000 || typeof value.due !== "string") return false
  const date = value.due
  return !date || (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date)
}

export function validWorkLog(value: unknown): value is WorkLog {
  return record(value) && value.version === 1 && record(value.entries) && Object.values(value.entries).every(validWork)
}
