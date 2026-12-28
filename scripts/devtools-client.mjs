import { setTimeout as sleep } from "node:timers/promises"

export function createDevToolsConnector(getLog, {
  timeoutMs = 30_000,
  attempts = 60,
  intervalMs = 500,
  targetError = (url, log) => `No debug target at ${url}. App log:\n${log.slice(-4000)}`,
  includeMethod = true,
} = {}) {
  return async (url, pick) => {
    for (let i = 0; i < attempts; i++) {
      let address
      try {
        address = (await (await fetch(url)).json()).find(pick)?.webSocketDebuggerUrl
      } catch {
        /* not up yet */
      }
      if (address) return connect(address, timeoutMs, includeMethod)
      await sleep(intervalMs)
    }
    throw new Error(targetError(url, getLog()))
  }
}

async function connect(wsUrl, timeoutMs, includeMethod) {
  const ws = new WebSocket(wsUrl)
  await new Promise((r, j) => {
    ws.addEventListener("open", r, { once: true })
    ws.addEventListener("error", j, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message)
      pending.delete(message.id)
    }
  })
  const send = (method, params = {}) =>
    new Promise((resolveSend, rejectSend) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectSend(new Error(`${method} timed out`))
      }, timeoutMs)
      pending.set(id, (message) => {
        clearTimeout(timer)
        if (message.error) rejectSend(new Error(includeMethod ? `${method}: ${message.error.message}` : message.error.message))
        else resolveSend(message.result)
      })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  return { ws, send, evaluate }
}
