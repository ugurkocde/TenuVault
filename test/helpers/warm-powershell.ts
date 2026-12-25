import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

interface Answer { output: string; failure: string | null; errors: string[] }

/** One PowerShell process that runs one script at a time. */
function startHost(pwsh: string) {
  const child = spawn(pwsh, ["-NoProfile", "-NonInteractive", "-File", fileURLToPath(new URL("../fixtures/warm-host.ps1", import.meta.url))])
  let current: { resolve: (answer: Answer) => void; reject: (error: Error) => void } | undefined
  let stderr = ""
  let ended = false
  const stop = (reason: string) => {
    ended = true
    child.kill("SIGKILL")
    current?.reject(new Error(`${reason}\n${stderr}`))
    current = undefined
  }
  const closed = new Promise<void>(resolve => {
    child.on("error", error => { stop(error.message); resolve() })
    child.on("close", code => { stop(`PowerShell ended early (${code}).`); resolve() })
  })
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text })
  child.stdin.on("error", error => stop(error.message))
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const answer = JSON.parse(line) as Answer
      current?.resolve(answer)
      current = undefined
    } catch { stop(`Unexpected PowerShell output: ${line}`) }
  })
  return {
    idle: () => !ended && !current,
    ask: (request: object) => new Promise<Answer>((resolve, reject) => {
      current = { resolve, reject }
      child.stdin.write(`${JSON.stringify(request)}\n`)
    }),
    stop,
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => stop("The test file ended."), 2000)
      await closed
      clearTimeout(timer)
    },
  }
}

/**
 * Runs PowerShell test scripts in one process, because starting PowerShell and compiling a runbook again
 * for every case takes most of a case's time. Each run gets its own runspace (test/fixtures/warm-host.ps1).
 * Use a separate process where a test needs one: other environment variables, a kill or an exit code.
 * A run never waits for or ends another one: while a script is still going, for example of a case that timed
 * out, the next run gets a new process. A script that takes longer than `timeout` ends its own process.
 */
export function warmPowerShell(pwsh: string, timeout = 25_000) {
  const hosts: Array<ReturnType<typeof startHost>> = []
  let closing = false
  return {
    /** Runs a script file with command line arguments ("-Name", "value", "-Switch") and returns what it printed. */
    async run([script, ...args]: string[], stdin = ""): Promise<string> {
      const parameters: Record<string, string | boolean> = {}
      for (let index = 0; index < args.length; index++) {
        const name = /^-([A-Za-z]\w*)$/.exec(args[index]!)?.[1]
        if (!name) throw new Error(`Expected a parameter name instead of ${args[index]}`)
        const value = args[index + 1]
        if (value === undefined || /^-[A-Za-z]\w*$/.test(value)) parameters[name] = true
        else { parameters[name] = value; index++ }
      }
      // A timed out case can still get here while the test file ends.
      if (closing) throw new Error("The test file ended.")
      let host = hosts.find(candidate => candidate.idle())
      if (!host) hosts.push(host = startHost(pwsh))
      const { stop } = host
      const timer = setTimeout(() => stop(`${script} did not finish within ${timeout} ms.`), timeout)
      try {
        const answer = await host.ask({ script, parameters, stdin })
        if (answer.failure !== null) throw new Error([answer.failure, ...answer.errors].join("\n"))
        return answer.output
      } finally { clearTimeout(timer) }
    },
    /** Ends every process and waits for it, so no test run leaves one behind, not even with a script still running. */
    async close(): Promise<void> {
      closing = true
      await Promise.all(hosts.map(host => host.close()))
    },
  }
}
