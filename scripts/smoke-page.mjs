class RetryablePageError extends Error {}

export function createSmokePage(send, sleep, licenseKey) {
  async function evaluate(expression) {
    const { result, error } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (!error && !result.exceptionDetails) return result.result.value

    // The optional key file supplies a real key. Chromium may echo it in the exception too.
    if (licenseKey && expression.includes(JSON.stringify(licenseKey))) throw new Error("Saving the license key failed")

    const line = expression.trim().replace(/\s+/g, " ")
    const check = line.length > 360 ? `${line.slice(0, 160)} ... ${line.slice(-200)}` : line
    if (error) {
      if (/navigated or closed|context was destroyed|cannot find (default execution )?context/i.test(error.message)) {
        throw new RetryablePageError(`${error.message} in ${check}`)
      }
      throw new Error(error.message)
    }
    const { exception, text } = result.exceptionDetails
    const message = `${check}: ${exception?.description ?? exception?.value ?? text ?? "evaluation failed"}`
    if (exception?.className === "SyntaxError" || exception?.className === "ReferenceError") throw new Error(message)
    throw new RetryablePageError(message)
  }

  async function waitForCondition(expression, timeout = 20000) {
    const start = Date.now()
    let lastError
    while (Date.now() - start < timeout) {
      try {
        if (await evaluate(expression)) return true
        lastError = undefined
      } catch (error) {
        if (!(error instanceof RetryablePageError)) throw error
        lastError = error
      }
      await sleep(250)
    }
    if (lastError) console.warn(`Timed out waiting for condition. Last page error: ${lastError.message}`)
    return false
  }

  return { evaluate, waitForCondition }
}
