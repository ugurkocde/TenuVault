import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { useFirstBackupHero } from "../../src/portal/components/dashboard/first-backup-hero"
import { backupSummary, type BackupState } from "../../src/portal/lib/backup-health"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TENANT = "ffc10f05-0000-4000-8000-000000000001"
const backup = (at: string, status: BackupState, runId?: string) => ({ timestamp: new Date(at), status, tenantId: TENANT, runId })

// Session 3f, tenant L1: two backups by 0.5.4 (each completed with warnings), one by 0.6, one by 0.5.4 after a
// downgrade (with warnings), and the run 0.5.4 refused before its sign-in, which 0.5.4 recorded as a failed attempt.
const L1 = [
  backup("2026-11-29T11:45:43Z", "partial"),
  backup("2026-11-29T11:46:11Z", "partial"),
  backup("2026-11-29T11:47:16Z", "success", "run-06"),
  backup("2026-11-29T11:50:31Z", "partial"),
]
const refused = [{ timestamp: new Date("2026-11-29T11:49:00Z"), tenantId: TENANT, runId: "run-054-refused" }]

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  localStorage.clear()
})

function heroVisible(history: ReturnType<typeof backupSummary> | null): boolean {
  let visible = false
  const Probe = () => {
    visible = useFirstBackupHero(TENANT, history).visible
    return null
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  roots.push(root)
  act(() => root.render(createElement(Probe)))
  return visible
}

describe("first backup card and success rate across 0.5.x and 0.6 runs", () => {
  it("counts every run, including those 0.5.4 made and the attempt it recorded", () => {
    const history = backupSummary(L1, refused, { since: new Date(0) })
    // Completed with warnings is not a success on the Completed without warnings tile: one of five runs had none.
    expect(history).toMatchObject({ stored: 4, successful: 1, completed: 4, failed: 4, finished: 5 })
  })

  it("does not greet a tenant whose earlier backups completed with warnings", () => {
    expect(heroVisible(backupSummary(L1, refused, { since: new Date(0) }))).toBe(false)
    // Nor after the latest of them, in any order.
    expect(heroVisible(backupSummary([backup("2026-11-29T11:45:43Z", "partial"), backup("2026-11-29T11:47:16Z", "success")], [], { since: new Date(0) }))).toBe(false)
    expect(localStorage.getItem(`tenuvault:dashboard:first-backup:${TENANT}`)).toBe("1")
  })

  it("greets a tenant whose first backup just finished, and not while its backups cannot be read", () => {
    expect(heroVisible(backupSummary([backup("2026-11-29T11:47:16Z", "success")], [], { since: new Date(0) }))).toBe(true)
    expect(heroVisible(backupSummary([backup("2026-11-29T11:47:16Z", "success")], refused, { since: new Date(0) }))).toBe(true)
    expect(heroVisible(null)).toBe(false)
  })
})
