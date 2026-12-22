import type { Mapping } from "./api"

const pairs = new Map<string, Mapping[]>()
const key = (source: string, target: string) => `${source.toLowerCase()}:${target.toLowerCase()}`
const sameReference = (a: Mapping, b: Mapping) => a.kind === b.kind && a.sourceId.toLowerCase() === b.sourceId.toLowerCase()

export function sessionMappings(source: string, target: string): Mapping[] {
  return pairs.get(key(source, target)) ?? []
}

/** Keeps the mappings of a tenant pair. One that is no longer listed stays without a target, so a plan made with it is known to be out of date. */
export function rememberMappings(source: string, target: string, mappings: Mapping[]) {
  const cleared = sessionMappings(source, target)
    .filter((known) => !mappings.some((mapping) => sameReference(mapping, known)))
    .map((known) => ({ ...known, targetId: "", confirmed: false }))
  pairs.set(key(source, target), [...mappings, ...cleared])
}
