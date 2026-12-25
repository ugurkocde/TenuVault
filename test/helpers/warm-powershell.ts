import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

interface Answer { output: string; failure: string | null; errors: string[] }
interface Waiting { resolve: (answer: Answer) => void; reject: (error: Error) => void }
interface Host { child: ChildProcessWithoutNullStreams; waiting: Waiting[]; stop: (reason: string) => void; closed: Promise<void> }

/**
 * Runs PowerShell test scripts in one process, because starting PowerShell and compiling a runbook again
 * for every case takes most of a case's time. Each run gets its own runspace (test/fixtures/warm-host.ps1).
 * Use a separate process where a test needs one: other environment variables, a kill or an exit code.
 * Run one script at a time. A script that takes longer than `timeout` ends the process, and so does the next
 * run when a script of a timed out case is still going, so a stalled script never fails another case.
 */
export function warmPowerShell(pwsh: string, timeout = 25_000) {
  let host: Host | undefined

  function start(): Host {
    const child = spawn(pwsh, ["-NoProfile", "-NonInteractive", "-File", fileURLToPath(new URL("../fixtures/warm-host.ps1", import.meta.url))])
    const waiting: Waiting[] = []
    let stderr = ""
    const stop = (reason: string) => {
      if (host?.child === child) host = undefined
      child.kill("SIGKILL")
      for (const run of waiting.splice(0)) run.reject(new Error(`${reason}\n${stderr}`))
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
        waiting.shift()?.resolve(answer)
      } catch { stop(`Unexpected PowerShell output: ${line}`) }
    })
    return { child, waiting, stop, closed }
  }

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
      if (host?.waiting.length) host.stop("The next run started before this one finished.")
      const current = host ??= start()
      let timer: NodeJS.Timeout | undefined
      try {
        const answer = await new Promise<Answer>((resolve, reject) => {
          current.waiting.push({ resolve, reject })
          timer = setTimeout(() => current.stop(`${script} did not finish within ${timeout} ms.`), timeout)
          current.child.stdin.write(`${JSON.stringify({ script, parameters, stdin })}\n`)
        })
        if (answer.failure !== null) throw new Error([answer.failure, ...answer.errors].join("\n"))
        return answer.output
      } finally { clearTimeout(timer) }
    },
    /** Ends the process and waits for it, so no test run leaves one behind, not even with a script still running. */
    async close(): Promise<void> {
      const current = host
      if (!current) return
      current.child.stdin.end()
      const timer = setTimeout(() => current.stop("The test file ended."), 2000)
      await current.closed
      clearTimeout(timer)
    },
  }
}
