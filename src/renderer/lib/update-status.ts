import { useCallback, useEffect, useRef, useState } from "react"
import type { UpdateStatus } from "../../shared/ipc"
import { bridge } from "./bridge"

/** Events can arrive before an earlier status read or command replies over IPC. */
export function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatus>({ state: "idle" })
  const revision = useRef(0)
  const request = useCallback(async (read: () => Promise<UpdateStatus>) => {
    const current = ++revision.current
    try {
      const result = await read()
      if (current === revision.current) setStatus(result)
    } catch (error) {
      if (current === revision.current) throw error
    }
  }, [])

  const check = useCallback((read = bridge.updates.check) => request(read).catch((error: unknown) => {
    setStatus(previous => ({
      state: "error", message: error instanceof Error ? error.message : String(error), previousInstall: previous.previousInstall,
    }))
  }), [request])

  useEffect(() => {
    const unsubscribe = bridge.updates.onChanged(next => {
      revision.current++
      setStatus(next)
    })
    void check(bridge.updates.status)
    return () => { revision.current++; unsubscribe() }
  }, [check])

  const install = useCallback((version: string) => request(() => bridge.updates.install(version)), [request])
  return { status, check, install }
}
