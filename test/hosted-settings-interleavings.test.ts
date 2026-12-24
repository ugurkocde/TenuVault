import assert from "node:assert/strict"
import { afterEach, it, vi } from "vitest"
import { TENANT_A as tenant } from "./feature-helpers"
import { coldStart, INSTALL, OTHER_INSTALL, owned, schedule as utcSchedule, settingsServer, signedInProfile } from "./hosted-settings-helpers"

// A local-time schedule avoids revalidating an IANA zone on every read. Both clocks start on Monday.
const { timeZone: _zone, ...schedule } = utcSchedule
const startTime = new Date(2026, 11, 7, 1).toISOString()
const due = new Date(2026, 11, 7, 5, 30).toISOString()
const initial = {
  app: { preferences: { retentionDays: 90 } },
  tenant: { schedule, scheduleOwner: owned(INSTALL).tenant.scheduleOwner, services: { conditionalAccess: { enabled: true } } },
}

const outcomes = ["delivered", "lost", "offline"] as const
const recoveries = ["retry", "restart", "debounce"] as const
type Start = "sharing" | "enable"
type Recovery = typeof recoveries[number]
type Outcome = typeof outcomes[number]

function scenarios(start: Start, first: Outcome, edit: "time" | "service") {
  const cases = []
  for (const pause of ["before", "during", "after"] as const)
  for (const other of ["none", "retention before upload", "retention", "schedule", "owner"] as const) {
    const merge = other === "retention before upload"
    if (merge && start === "enable") continue
    // There is no shared document for a second admin to edit yet.
    const empty = start === "enable" && first === "offline"
    if (empty && other !== "none") continue

    const competing = other === "schedule" || other === "owner"
    const needsWrite = (first === "offline" && edit === "service") ||
      (!competing && (first === "offline" || pause !== "before"))
    const enabled = start === "sharing" || first === "delivered"
    const timer = enabled && (pause === "after" || (pause === "during" && first === "delivered" && !merge))
    for (const recover of recoveries) {
      // Only a new edit or a successful upload with pending changes arms the timer.
      if (recover === "debounce" && !timer) continue
      for (const second of needsWrite ? outcomes : [undefined]) {
        for (const finish of !second || second === "delivered" ? [undefined] : recoveries) {
          if (finish === "debounce" && !enabled) continue
          cases.push({ start, edit, pause, first, other, recover, second, finish })
        }
      }
    }
  }
  return cases
}

type Scenario = ReturnType<typeof scenarios>[number]

async function run(s: Scenario) {
  vi.clearAllTimers()
  vi.setSystemTime(new Date(startTime))
  const enabling = s.start === "enable"
  const replies = [s.first, s.second]
  let uploads = 0
  const server = settingsServer(enabling ? null : initial, async commit => {
    const outcome = replies[uploads++] ?? "delivered"
    if (outcome !== "offline") commit()
    if (uploads === 1 && s.pause === "during") pause()
    if (outcome !== "delivered") throw new Error(outcome)
  })
  const p = signedInProfile(server.fetch)
  p.advance(startTime)
  p.accounts.set(tenant, "a")
  let sync = p.sync
  await sync.signedIn(tenant)
  const time = s.edit === "time" ? "05:00" : schedule.time
  const local = { ...schedule, tenantId: tenant, time }
  if (enabling || s.edit === "time") p.scheduler.set(local)
  if (s.edit === "service") p.modules.set(tenant, "conditionalAccess", enabling)
  sync.localChanged()
  function pause() {
    p.scheduler.set({ ...local, enabled: false })
    sync.localChanged()
  }
  if (s.other === "retention before upload") {
    server.replace({ ...initial, app: { preferences: { retentionDays: 180 } } })
  }
  if (s.pause === "before") pause()
  if (enabling) await sync.setEnabled(tenant, true)
  else await sync.sync(tenant)
  assert.equal(uploads, 1, "first upload missing")
  if (s.pause === "after") pause()

  async function checkPaused(step: string) {
    assert.equal(p.scheduler.stored()[0]?.enabled, false, `local schedule was re-enabled ${step}`)
    // Advance only the scheduler clock so the pending debounce and recovery still run in order.
    p.advance(due)
    await p.scheduler.tick()
    assert.equal(p.run.mock.calls.length, 0, `paused schedule ran at its next slot ${step}`)
    p.advance(startTime)
  }
  await checkPaused("after first upload")

  const previous = server.current()
  if (previous && s.other !== "none" && s.other !== "retention before upload") {
    const next = structuredClone(previous)
    if (s.other === "retention") next.app.preferences = { retentionDays: 180 }
    if (s.other === "schedule") next.tenant.schedule = { ...schedule, time: "07:00" }
    if (s.other === "owner") next.tenant.scheduleOwner = { installId: OTHER_INSTALL, since: new Date().toISOString() }
    server.replace(next)
  }
  const winner = server.current()?.tenant

  async function recover(how: Recovery) {
    if (how === "restart") {
      vi.clearAllTimers()
      sync = coldStart(p, server.fetch)
      await sync.signedIn(tenant)
      // An interrupted enable with no server document needs a fresh opt-in.
      if (!server.current()) await sync.setEnabled(tenant, true)
    } else if (how === "retry") await sync.retry(tenant)
    else await vi.advanceTimersByTimeAsync(2000)
    if (s.other !== "schedule") await checkPaused(`after ${how} (uploads=${uploads})`)
  }
  await recover(s.recover)
  const recoveryUploads = uploads
  if (s.finish) {
    if (s.finish === "debounce") {
      p.modules.set(tenant, "entra", true)
      sync.localChanged()
    }
    await recover(s.finish)
  }

  const state = sync.state(tenant)
  const remote = server.current()
  assert(remote, "sharing never started")
  const here = p.scheduler.stored()[0]
  assert(here, "local schedule disappeared")
  if (s.other === "schedule" || s.other === "owner") {
    assert.deepEqual(remote.tenant.schedule, winner?.schedule, "overwrote the other admin's schedule")
    assert.deepEqual(remote.tenant.scheduleOwner, winner?.scheduleOwner, "overwrote the other admin's owner")
    if (s.other === "schedule") {
      assert.partialDeepStrictEqual(here, { ...schedule, time: "07:00" }, "did not adopt the other admin's schedule")
    }
    const pending = s.pause !== "before" || (!enabling && s.first !== "delivered")
    const different = s.other === "schedule" || s.pause !== "before" || s.first === "offline"
    if (pending && different) assert.match(state.notice ?? "", /Another admin changed the backup schedule/, "missing schedule conflict notice")
    else assert.equal(state.notice, undefined, "reported a conflict without a competing pause")
  } else {
    assert.equal(here.time, time, "lost local schedule time")
    assert.partialDeepStrictEqual(remote.tenant.schedule, { enabled: false, time }, "server lost the pause or schedule time")
    assert.equal(state.notice, undefined, "spurious conflict notice")
  }
  if (s.other === "retention" || s.other === "retention before upload") {
    assert.partialDeepStrictEqual(remote.app.preferences, { retentionDays: 180 }, "overwrote remote retention")
    assert.equal(p.preferences.get().retentionDays, 180, "lost remote retention locally")
  }
  if (s.edit === "service") {
    assert.partialDeepStrictEqual(remote.tenant.services, { conditionalAccess: { enabled: enabling } }, "lost service edit on server")
    assert.equal(p.modules.get(tenant).conditionalAccess.enabled, enabling, "lost local service edit")
  }
  if (s.finish === "debounce") {
    assert.partialDeepStrictEqual(remote.tenant.services, { entra: { enabled: true } }, "lost the edit that triggered debounce")
  }
  if (s.second) assert.equal(recoveryUploads, 2, "recovery did not attempt the second upload")
  assert.equal(state.phase, "synced", "sync did not converge")
  const saved = JSON.parse(p.store.get(`hostedSettings.snapshot.${tenant}`) ?? "null")
  assert(saved && !saved.pending && !saved.inFlight && !saved.needsApply, "unfinished sync in persisted snapshot")
  assert.equal(vi.getTimerCount(), 0, "sync still has scheduled work")
  const settled = uploads
  await sync.sync(tenant)
  if (s.other !== "schedule") await checkPaused("after checking convergence")
  assert.equal(sync.state(tenant).phase, "synced", "sync did not stay settled")
  assert.equal(uploads, settled, "synced profile uploaded again")
  assert.equal(vi.getTimerCount(), 0, "sync still has scheduled work")
}

afterEach(() => vi.useRealTimers())

for (const start of ["sharing", "enable"] as const) {
  for (const first of outcomes)
  for (const edit of ["time", "service"] as const) {
    const cases = scenarios(start, first, edit)
    it(`keeps schedule pauses through ${cases.length} interleavings (start=${start}, first=${first}, edit=${edit})`, async () => {
      assert(cases.length, "empty exploration")
      vi.useFakeTimers()
      const failures: string[] = []
      for (const scenario of cases) {
        try {
          await run(scenario)
        } catch (error) {
          failures.push(`${JSON.stringify(scenario)}: ${error instanceof Error ? error.message : error}`)
        }
      }
      if (failures.length) throw new Error(`${failures.length} failed scenarios\n${failures.join("\n")}`)
    }, 20_000)
  }
}
