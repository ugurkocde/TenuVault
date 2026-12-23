import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { retireFirstBackupHero, useFirstBackupHero, type FirstBackupHeroOptions } from "../../src/portal/components/dashboard/first-backup-hero"
import { backupSummary, type BackupState } from "../../src/portal/lib/backup-health"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TENANT = "ffc10f05-0000-4000-8000-000000000001"
const OTHER_TENANT = "ffc10f05-0000-4000-8000-000000000002"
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

function mountHero(
  history: ReturnType<typeof backupSummary> | null,
  options: FirstBackupHeroOptions = { schedulesReady: true },
  tenantId = TENANT,
) {
  let state: ReturnType<typeof useFirstBackupHero> = { visible: false, dismiss: () => {} }
  const Probe = ({ h, opts, id }: { h: ReturnType<typeof backupSummary> | null; opts: FirstBackupHeroOptions; id: string }) => {
    state = useFirstBackupHero(id, h, opts)
    return null
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  roots.push(root)
  const render = (h = history, opts = options, id = tenantId) => {
    act(() => root.render(createElement(Probe, { h, opts, id })))
    return state
  }
  render()
  return { get: () => state, rerender: render }
}

function heroVisible(
  history: ReturnType<typeof backupSummary> | null,
  options: FirstBackupHeroOptions = { schedulesReady: true },
  tenantId = TENANT,
): boolean {
  return mountHero(history, options, tenantId).get().visible
}

describe("first backup banner and success rate across 0.5.x and 0.6 runs", () => {
  const singleSuccess = () => backupSummary([backup("2026-11-29T11:47:16Z", "success")], [], { since: new Date(0) })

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
    expect(heroVisible(singleSuccess())).toBe(true)
    expect(heroVisible(backupSummary([backup("2026-11-29T11:47:16Z", "success")], refused, { since: new Date(0) }))).toBe(true)
    expect(heroVisible(null)).toBe(false)
  })

  it("stays hidden after dismissal, across remounts, without affecting another tenant", () => {
    const first = mountHero(singleSuccess())
    expect(first.get().visible).toBe(true)

    act(() => first.get().dismiss())
    expect(first.get().visible).toBe(false)
    expect(localStorage.getItem(`tenuvault:dashboard:first-backup:${TENANT}`)).toBe("1")

    // Remounting for the same tenant stays hidden (even with uppercase GUID).
    expect(heroVisible(singleSuccess(), { schedulesReady: true }, TENANT.toUpperCase())).toBe(false)
    // Another tenant with its own first backup still sees the banner.
    expect(heroVisible(singleSuccess(), { schedulesReady: true }, OTHER_TENANT)).toBe(true)
  })

  it("retires permanently once automatic backups are turned on, even if turned off later", () => {
    const first = mountHero(singleSuccess(), { scheduleEnabled: false, schedulesReady: true })
    expect(first.get().visible).toBe(true)

    first.rerender(singleSuccess(), { scheduleEnabled: true, schedulesReady: true })
    expect(first.get().visible).toBe(false)
    expect(localStorage.getItem(`tenuvault:dashboard:first-backup:${TENANT}`)).toBe("1")

    // Disabling the schedule later never brings the first-backup banner back.
    first.rerender(singleSuccess(), { scheduleEnabled: false, schedulesReady: true })
    expect(first.get().visible).toBe(false)
    expect(heroVisible(singleSuccess(), { scheduleEnabled: false, schedulesReady: true })).toBe(false)
  })

  it("retires permanently when a schedule is saved away from the Dashboard and later turned off", () => {
    // User clicks "Turn on daily backups", saves it on the Schedule tab, then turns it off before returning to Dashboard.
    retireFirstBackupHero(TENANT.toUpperCase())
    expect(localStorage.getItem(`tenuvault:dashboard:first-backup:${TENANT}`)).toBe("1")
    expect(heroVisible(singleSuccess(), { scheduleEnabled: false, schedulesReady: true })).toBe(false)
    // Other tenants are unaffected.
    expect(heroVisible(singleSuccess(), { scheduleEnabled: false, schedulesReady: true }, OTHER_TENANT)).toBe(true)
  })

  it("defaults schedulesReady to false and waits until schedules load without retiring prematurely", () => {
    // Omitting options keeps the banner hidden until schedule state is confirmed.
    expect(heroVisible(singleSuccess(), {})).toBe(false)
    const first = mountHero(singleSuccess(), { scheduleEnabled: false, schedulesReady: false })
    expect(first.get().visible).toBe(false)
    expect(localStorage.getItem(`tenuvault:dashboard:first-backup:${TENANT}`)).toBeNull()

    first.rerender(singleSuccess(), { scheduleEnabled: false, schedulesReady: true })
    expect(first.get().visible).toBe(true)
  })

  it("treats empty tenant IDs as a no-op on dismiss and retire", () => {
    const empty = mountHero(singleSuccess(), { schedulesReady: true }, "   ")
    expect(empty.get().visible).toBe(false)
    act(() => empty.get().dismiss())
    retireFirstBackupHero("  ")
    expect(localStorage.length).toBe(0)
  })
})
