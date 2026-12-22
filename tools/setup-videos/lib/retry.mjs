/**
 * @template T
 * @param {(attempt: number) => T | Promise<T>} action
 * @param {{
 *   attempts?: number,
 *   deadline?: number,
 *   delayMs: number,
 *   retryable?: (error: unknown) => boolean,
 *   onRetry?: (error: unknown, attempt: number) => void | Promise<void>,
 *   pause?: (ms: number) => Promise<void>,
 * }} options
 * @returns {Promise<T>}
 */
export async function retry(action, {
  attempts = Infinity,
  deadline = Infinity,
  delayMs,
  retryable = () => true,
  onRetry,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  if (attempts < 1 || Date.now() >= deadline) throw new RangeError("Retry limits prevent the first attempt.")

  for (let attempt = 1; ; attempt++) {
    try {
      return await action(attempt)
    } catch (error) {
      if (!retryable(error) || attempt >= attempts || Date.now() >= deadline) throw error
      await onRetry?.(error, attempt)
      await pause(delayMs)
      if (Date.now() >= deadline) throw error
    }
  }
}
