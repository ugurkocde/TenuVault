import { useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import type { McpSidebarStatus } from "../../shared/ipc"
import { bridge } from "../lib/bridge"

export function McpSidebarIndicator({ pendingOnly = false }: { pendingOnly?: boolean }) {
  const ui = useUiText()
  const [status, setStatus] = useState<McpSidebarStatus>()
  useEffect(() => {
    let current = true
    const unsubscribe = bridge.mcp.onStatusChanged(next => {
      current = false
      setStatus(next)
    })
    void bridge.mcp.status().then(next => { if (current) setStatus(next) }, () => undefined)
    return () => { current = false; unsubscribe() }
  }, [])

  if (pendingOnly && !status?.pendingCount) return null
  const label = status?.serverRunning ? ui("mcpSidebarIndicator.localMcpServerRunning") : status?.enabled ? ui("mcpSidebarIndicator.localMcpServerStopped") : ui("mcpSidebarIndicator.localMcpServerOff")
  return (
    <span className="ml-auto flex items-center gap-2">
      {!!status?.pendingCount && (
        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900" aria-label={ui("mcpSidebarIndicator.countPendingApprovals", { count: status.pendingCount })}>
          {status.pendingCount}
        </span>
      )}
      {!pendingOnly && <span role="img" aria-label={label} title={label} className={`size-2 rounded-full ${status?.serverRunning ? "bg-emerald-500" : "bg-gray-400"}`} />}
    </span>
  )
}
