/**
 * One bounded retry delay for Microsoft Graph and storage reads.
 *
 * Honors the server-provided Retry-After (seconds or HTTP date, plus the Azure
 * x-ms-retry-after-ms header) and never shortens it: a delay beyond the bound
 * fails instead of retrying early. Without a usable server delay the fallback
 * uses full jitter up to the exponential bound for the attempt.
 */
export const MAX_RETRY_DELAY_MS = 5 * 60_000

/** The service asked for a pause longer than the bound, so the request is not retried. */
export class RetryDelayError extends Error {
  constructor() {
    super("The service requested a retry delay longer than 5 minutes. Retry this backup later.")
  }
}

export const retryableStatus = (status: number) => status === 429 || status >= 500

export function retryDelay(response: Response | undefined, attempt: number, random = Math.random): number {
  const header = response?.headers.get("retry-after")?.trim()
  const seconds = header ? Number(header) : NaN
  const date = header && Number.isNaN(seconds) ? Date.parse(header) : NaN
  const retryAfter = Number.isFinite(date) ? Math.max(0, date - Date.now()) : seconds * 1000
  const azureHeader = response?.headers.get("x-ms-retry-after-ms")?.trim()
  const azureDelay = azureHeader ? Number(azureHeader) : NaN
  // Keep the longer valid delay if the server provided both headers.
  const delay = Math.max(retryAfter >= 0 ? retryAfter : -1, azureDelay >= 0 ? azureDelay : -1)
  if (delay > MAX_RETRY_DELAY_MS) throw new RetryDelayError()
  return delay >= 0 ? delay : random() * Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** attempt)
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, Math.ceil(ms))
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
