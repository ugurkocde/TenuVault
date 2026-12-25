import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

interface Answer { output: string; failure: string | null; errors: string[] }
interface Waiting { resolve: (answer: Answer) => void; reject: (error: Error) => void }

/**
 * Runs PowerShell test scripts in one process, because starting PowerShell and compiling a runbook again
 * for every case takes most of a case's time. Each run gets its own runspace (test/fixtures/warm-host.ps1).
 * Use a separate process where a test needs one: other environment variables, a kill or an exit code.
 */
export function warmPowerShell(pwsh: string) {
  let host: ChildProcessWithoutNullStreams | undefined
  const waiting: Waiting[] = []
  let stderr = ""

  function start() {
    const child = spawn(pwsh, ["-NoProfile", "-NonInteractive", "-File", fileURLToPath(new URL("../fixtures/warm-host.ps1", import.meta.url))])
    stderr = ""
    const stop = (reason: string) => {
      if (host !== child) return
      host = undefined
      for (const run of waiting.splice(0)) run.reject(new Error(`${reason}\n${stderr}`))
    }
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text })
    child.on("error", error => stop(error.message))
    child.on("close", code => stop(`PowerShell ended early (${code}).`))
    child.stdin.on("error", error => stop(error.message))
    createInterface({ input: child.stdout }).on("line", line => {
      const run = waiting.shift()
      try { run?.resolve(JSON.parse(line) as Answer) } catch { run?.reject(new Error(`Unexpected PowerShell output: ${line}`)) }
    })
    return child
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
      host ??= start()
      const child = host
      const answer = await new Promise<Answer>((resolve, reject) => {
        waiting.push({ resolve, reject })
        child.stdin.write(`${JSON.stringify({ script, parameters, stdin })}\n`)
      })
      if (answer.failure !== null) throw new Error([answer.failure, ...answer.errors].join("\n"))
      return answer.output
    },
    /** Ends the process and waits for it, so no test run leaves one behind. */
    async close(): Promise<void> {
      const child = host
      if (!child) return
      const closed = new Promise<void>(resolve => { child.once("close", () => resolve()) })
      child.stdin.end()
      await closed
    },
  }
}
