import { extractOibId } from "./manifest"
import { baseName } from "./match"
import type { OibPlatform } from "./types"

export interface OibIdentity {
  platform?: OibPlatform
  oibId?: string
  policyBaseName?: string
}

export function oibIdentity(platform: OibPlatform, name: string, description: unknown): OibIdentity {
  return { platform, oibId: extractOibId(description), policyBaseName: baseName(name) }
}

export function sameOibIdentity(a: OibIdentity, b: OibIdentity): boolean {
  if (a.oibId && b.oibId) return a.oibId.toLowerCase() === b.oibId.toLowerCase()
  return !!a.platform && a.platform === b.platform && !!a.policyBaseName && a.policyBaseName === b.policyBaseName
}
