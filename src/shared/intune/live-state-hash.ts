import { createHash } from "node:crypto"

/** Stable JSON for hashing a live Graph object: sorted keys, arrays keep order. */
export function stableLiveJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (Array.isArray(value)) return `[${value.map(stableLiveJson).join(",")}]`
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort()
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableLiveJson((value as Record<string, unknown>)[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

export function liveStateHash(value: unknown): string {
  return createHash("sha256").update(stableLiveJson(value)).digest("hex")
}

/** Sentinel expected-hash for an MCP replace preview that confirmed no live object exists. */
export const MCP_LIVE_ABSENT = "absent"

/** Thrown by the MCP verifyCurrent hook when the live object drifted since preview. */
export class LiveDriftedError extends Error {
  constructor() { super("skipped_drifted: The live policy changed since the preview. Run preview_restore again.") }
}
