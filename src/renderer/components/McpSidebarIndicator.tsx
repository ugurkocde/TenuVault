import { useEffect, useState } from "react"
import type { McpSidebarStatus } from "../../shared/ipc"
import { bridge } from "../lib/bridge"

export function McpSidebarIndicator() {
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

  const label = status?.serverRunning ? "Local MCP server running" : status?.enabled ? "Local MCP server stopped" : "Local MCP server off"
  return (
    <span className="ml-auto flex items-center gap-2">
      {!!status?.pendingCount && (
        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900" aria-label={`${status.pendingCount} pending approvals`}>
          {status.pendingCount}
        </span>
      )}
      <span role="img" aria-label={label} title={label} className={`size-2 rounded-full ${status?.serverRunning ? "bg-emerald-500" : "bg-gray-400"}`} />
    </span>
  )
}
