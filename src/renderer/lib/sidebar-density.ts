import { useSyncExternalStore } from "react"

const key = "tenuvault.sidebar.density"
export type SidebarDensity = "compact" | "balanced" | "roomy"

function readDensity(): SidebarDensity {
  try {
    const saved = localStorage.getItem(key)
    if (saved === "compact" || saved === "roomy") return saved
  } catch { /* Use the default when storage is unavailable. */ }
  return "balanced"
}

let density = readDensity()
const subscribers = new Set<() => void>()
function subscribe(listener: () => void) {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}

export function useSidebarDensity() {
  return useSyncExternalStore(subscribe, () => density)
}

export function setSidebarDensity(value: SidebarDensity) {
  density = value
  try { localStorage.setItem(key, value) } catch { /* Still apply for this session. */ }
  subscribers.forEach(listener => listener())
}
