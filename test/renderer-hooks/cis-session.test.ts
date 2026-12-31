import { act, createElement, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WORKSPACE_UNREADABLE_MESSAGE } from "../../src/shared/frameworks/workspace-history"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const appInfo = vi.hoisted(() => vi.fn())
const confirmCalls = vi.hoisted(() => [] as { title: string; confirmLabel?: string; destructive?: boolean }[])
const tenantId = "11111111-1111-1111-1111-111111111111"

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: { app: { info: appInfo, openExternal: async () => undefined }, license: { open: async () => undefined } },
}))
vi.mock("../../src/renderer/components/RestoreAccess", () => ({
  useRestoreAccess: () => ({ issuesFor: () => [], checking: false }), RestoreAccess: () => null,
}))
vi.mock("../../src/renderer/lib/framework-jobs", () => ({ useFrameworkJobs: () => [] }))
// The shared CIS job store is module state that outlives each test: a run started in one test
// stays "running" there (the stub fails assess-jobs) and keeps polling assess-jobs every second
// into later tests. The store has its own tests, so the page here records nothing in it.
vi.mock("../../src/renderer/lib/cis-jobs", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/renderer/lib/cis-jobs")>(),
  noteCisJobStarted: () => undefined,
  refreshCisJobs: async () => undefined,
}))
vi.mock("../../src/portal/contexts/TenantContext", () => ({
  useSelectedTenant: () => ({ selectedTenant: { id: "local", name: "Synthetic tenant", credentials: { tenantId, appId: "22222222-2222-2222-2222-222222222222" } }, selectedTenantId: "local", setSelectedTenantId: () => undefined }),
  useTenants: () => [{ id: "local", name: "Synthetic tenant", credentials: { tenantId } }, { id: "other", name: "Other", credentials: { tenantId: "other" } }],
}))
vi.mock("../../src/renderer/lib/license", () => ({
  useTenantPlan: vi.fn(() => "pro"),
  useLicense: () => ({ status: null, error: null, refresh: async () => undefined }),
  tenantLicense: (_status: unknown, id: string) => id === "other" ? "msp" : undefined,
  tenantPlan: (plan: string) => plan ?? null,
}))
vi.mock("../../src/portal/components/ConfirmDialog", () => ({
  useConfirm: () => ({ confirm: async (options: { title: string; confirmLabel?: string; destructive?: boolean }) => { confirmCalls.push(options); return true }, confirmDialog: null }),
}))

import { useTenantPlan } from "../../src/renderer/lib/license"
import FrameworksPage from "../../src/renderer/pages/FrameworksPage"
import { refreshInternalCisBenchmarks, resetInternalCisBenchmarks } from "../../src/renderer/lib/internal-cis"

const reference = "synthetic-os 9.9.9 Level 1"
const policy = { name: "Synthetic policy", platforms: "windows10", technologies: "mdm", description: "Synthetic", provenance: { schemaVersion: 1, benchmark: "synthetic-os", version: "9.9.9", level: "Level 1", sourceFile: "synthetic.json" },
  settings: [{ settingInstance: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance", settingDefinitionId: "synthetic_setting", choiceSettingValue: { value: "synthetic_on", children: [] } } }] }
function assessment(runId: string, status: "Missing" | "Present", assessedAt: string) {
  return { runId, tenantId, frameworkId: "cis-benchmarks", reference, assessedAt, policyCount: 1,
    findings: [{ key: "0:0", policyIndex: 0, settingIndex: 0, policyName: "Synthetic policy", settingId: "synthetic_setting", status, recommended: policy.settings[0]!.settingInstance, observed: [] }] }
}
const saved = assessment("run-saved", "Missing", "2026-10-15T10:00:00Z")
const fresh = assessment("run-fresh", "Present", "2026-10-16T10:00:00Z")
function workspace(history: ReturnType<typeof assessment>[]) {
  return { version: 1, tenantId, frameworkId: "cis-benchmarks", policies: [policy], reference, updatedAt: "2026-10-15T10:00:00Z", history: history.map(item => ({ assessment: item, policies: [policy] })), capacity: { count: history.length, limit: 50, full: false, reason: null } }
}
function snapshot(phase: string, extra: object = {}) {
  return { jobId: "job-1", phase, status: phase, state: phase, tenantId, frameworkId: "cis-benchmarks", read: phase === "reading" ? 3 : 0, total: phase === "reading" ? 10 : 0, currentPolicy: "", comparedPolicies: 0, packPolicies: 1, currentPackPolicy: "", findings: [], nextSince: 0, error: null, assessment: null, ...extra }
}

type Answer = { status?: number; body: unknown }
/**
 * A local framework service. `answer` handles assessment actions; workspace actions use `state`.
 * workspace-open asks `answer` for "running-job" (a stub hook, not a request) to learn the running job, as main reads both together.
 */
function stubService(options: { history?: ReturnType<typeof assessment>[]; unreadable?: boolean; answer?: (body: Record<string, unknown>) => Answer }) {
  const state = { unreadable: !!options.unreadable, current: workspace(options.history ?? [saved]) }
  const actions: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path !== "/api/frameworks") return Response.json({ deployments: [] })
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    actions.push(body)
    if (body.action === "workspace-waiting-checks") return Response.json([])
    if (body.action === "workspace-delete") { state.unreadable = false; state.current = { ...workspace([]), policies: [], reference: "" }; return Response.json(state.current) }
    if (body.action === "workspace-open" && !state.unreadable) {
      const job = options.answer?.({ ...body, action: "running-job" }) ?? { body: { jobId: null } }
      if ((job.status ?? 200) >= 400) return Response.json(job.body, { status: job.status })
      const found = job.body as { jobId?: string | null }
      return Response.json({ workspace: state.current, activeJob: found.jobId ? found : null })
    }
    if (String(body.action).startsWith("workspace-")) return state.unreadable ? Response.json({ error: WORKSPACE_UNREADABLE_MESSAGE }, { status: 400 }) : Response.json(state.current)
    const result = options.answer?.(body) ?? (body.action === "running-job" ? { body: { jobId: null } } : { status: 500, body: { error: "unexpected" } })
    return Response.json(result.body, { status: result.status ?? 200 })
  }))
  return { state, actions }
}

const roots: Root[] = []
const containers: HTMLDivElement[] = []
function render(path = "/portal/frameworks/cis-benchmarks?view=results", strict = false): { container: HTMLDivElement; navigate: (to: string) => void } {
  const container = document.createElement("div")
  document.body.appendChild(container)
  containers.push(container)
  const root = createRoot(container)
  roots.push(root)
  const tree = (to: string) => {
    const app = createElement(MemoryRouter, { key: to, initialEntries: [to] }, createElement(Routes, null, createElement(Route, { path: "/portal/frameworks/:frameworkId", element: createElement(FrameworksPage) }), createElement(Route, { path: "/portal/dashboard", element: createElement("p", null, "Dashboard") })))
    return strict ? createElement(StrictMode, null, app) : app
  }
  act(() => { root.render(tree(path)) })
  return { container, navigate: to => act(() => { root.render(tree(to)) }) }
}
async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Condition not met in time.")
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
  }
}
const buttonNamed = (container: HTMLElement, name: string) => [...container.querySelectorAll("button")].find(item => item.textContent === name)
const results = (container: HTMLElement) => container.querySelector('[aria-label="Assessment results"]')
const levelSummary = (container: HTMLElement) => container.querySelector('[aria-label="Level 1 summary"]')?.textContent ?? ""

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  for (const container of containers.splice(0)) container.remove()
  confirmCalls.splice(0)
  resetInternalCisBenchmarks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe("CIS Benchmarks results across navigation", () => {
  it("opens on the newest saved assessment as current results, not the empty setup", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({})
    const { container } = render()
    await flush()
    expect(results(container)).not.toBeNull()
    expect(container.querySelector("#cis-delivered-title")).toBeNull()
    expect(levelSummary(container)).toContain("0%")
    // Saved results are read-only until a fresh run: nothing can be selected, excluded or remediated from them.
    expect(container.textContent).toContain("Showing a saved assessment. Run again to get current evidence")
    const boxes = [...container.querySelectorAll<HTMLInputElement>('[aria-label="Assessment results"] input[type="checkbox"]')]
    expect(boxes.length).toBe(0)
    expect(boxes.every(box => box.disabled)).toBe(true)
    // The saved view says it is read-only in place of a disabled Select all deviating.
    expect([...container.querySelectorAll("button")].some(item => item.textContent?.startsWith("Select all deviating"))).toBe(false)
    expect(buttonNamed(container, "Run again")?.disabled).toBe(false)
    // The root route always leads back to the hub.
    const page = render("/portal/dashboard")
    await flush()
    page.navigate("/portal/frameworks/cis-benchmarks")
    await flush()
    expect(results(page.container)).toBeNull()
    expect(buttonNamed(page.container, "Saved assessments")).toBeDefined()
  })

  it("shows a loading state, not the empty setup, until the saved workspace has loaded", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({})
    const answer = globalThis.fetch as unknown as (path: string, init?: RequestInit) => Promise<Response>
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => { if (String(init?.body).includes("workspace-open")) await gate; return answer(path, init) }))
    const { container } = render()
    await flush()
    expect(container.textContent).toContain("Loading saved assessments")
    expect(container.querySelector("#cis-delivered-title")).toBeNull()
    expect(buttonNamed(container, "Start assessment")).toBeUndefined()
    release()
    await flush()
    expect(results(container)).not.toBeNull()
    expect(container.textContent).not.toContain("Loading saved assessments")
  })

  it("opens the saved results without waiting for the internal claim, which only Build Kit import needs", async () => {
    appInfo.mockImplementation(() => new Promise(() => undefined))
    stubService({})
    const { container } = render()
    await flush()
    expect(container.textContent).not.toContain("Coming soon")
    expect(container.textContent).not.toContain("Checking access")
    expect(results(container)).not.toBeNull()
  })

  it("opens the CIS page when the internal claim read fails", async () => {
    appInfo.mockRejectedValue(new Error("bridge unavailable"))
    stubService({})
    const { container } = render()
    await flush()
    expect(container.textContent).not.toContain("Coming soon")
    expect(container.textContent).not.toContain("could not be checked")
    expect(results(container)).not.toBeNull()
  })

  it("opens on setup with the loaded pack when a different pack was loaded after the saved assessment", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { state } = stubService({})
    state.current = { ...state.current, reference: "other-os 1.0.0 Level 1" }
    const { container } = render()
    await flush()
    expect(results(container)).toBeNull()
    expect(container.querySelector("#cis-delivered-title")).not.toBeNull()
  })

  it("follows an assessment still running for this tenant and shows its results when it finishes", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    let polls = 0
    const { actions } = stubService({ history: [], answer: body => {
      if (body.action === "running-job") return { body: { jobId: "job-1", reference, policies: [policy] } }
      if (body.action === "assess-status") { polls += 1; return { body: polls === 1 ? snapshot("reading") : snapshot("done", { assessment: fresh }) } }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await waitFor(() => container.textContent.includes("Reading tenant policies"))
    expect(container.textContent).toContain("3 of 10 policies read")
    // The run shows as a full-page overlay with one overall progress bar, not an inline card.
    const overlay = container.querySelector('[aria-label="Assessment in progress"]')
    // A named region, not a generic div, so screen readers announce the label when focus lands here.
    expect(overlay?.getAttribute("role")).toBe("region")
    expect(overlay?.className).toContain("fixed")
    expect(overlay?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("15")
    expect(actions.some(body => body.action === "assess-start")).toBe(false)
    await waitFor(() => !!results(container))
    expect(container.querySelector('[aria-label="Assessment in progress"]')).toBeNull()
    expect(container.querySelector('[aria-label="Results header"]')?.className).toContain("run-results-reveal")
    // Focus lands on the revealed results instead of being lost when the overlay unmounts.
    await waitFor(() => document.activeElement === container.querySelector('[aria-label="Results header"]'))
    expect(levelSummary(container)).toContain("100%")
  })

  it("goes back to the results from setup through the Understand step", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({})
    const { container } = render()
    await flush()
    await act(async () => { buttonNamed(container, "New assessment")!.click() })
    expect(results(container)).toBeNull()
    // Setup over the results: Assess remains the current step, not Understand.
    expect(container.querySelector('nav[aria-label="CIS Benchmarks progress"] [aria-current="step"]')?.textContent).toBe("1Step 1: Assess")
    // The Assessment coverage panel is information: neutral, not the blue the app remaps to coral.
    const coverage = [...container.querySelectorAll("details")].find(item => item.querySelector("summary")?.textContent?.includes("Assessment coverage"))
    for (const element of [coverage!, ...coverage!.querySelectorAll("svg, summary + div")]) expect(element.getAttribute("class")).not.toMatch(/blue/)
    const review =[...container.querySelectorAll('nav[aria-label="CIS Benchmarks progress"] button')].find(item => item.textContent?.includes("Understand"))
    expect(review).toBeDefined()
    await act(async () => { (review as HTMLButtonElement).click() })
    expect(results(container)).not.toBeNull()
  })

  it("keeps the CIS page mounted when access reads false mid-session", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({})
    const { container } = render()
    await flush()
    appInfo.mockResolvedValue({ internalCisBenchmarks: false })
    await act(async () => { await refreshInternalCisBenchmarks() })
    await flush()
    expect(container.textContent).not.toContain("Coming soon")
    expect(results(container)).not.toBeNull()
  })
})

describe("Run again", () => {
  it("keeps the previous results visible while re-running and after a failed re-run", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    let polls = 0
    const { actions } = stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") { polls += 1; return { body: polls === 1 ? snapshot("reading") : snapshot("failed", { error: "Request failed (502) at /beta/deviceManagement/configurationPolicies." }) } }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await flush()
    expect(buttonNamed(container, "Run comparison again")).toBeUndefined()
    expect([...container.querySelectorAll("button")].filter(item => item.textContent === "Run again")).toHaveLength(1)
    buttonNamed(container, "Run again")!.focus()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => container.textContent.includes("Re-running assessment: reading tenant policies"))
    expect(results(container)).not.toBeNull()
    expect(levelSummary(container)).toContain("0%")
    expect(buttonNamed(container, "Re-running")?.disabled).toBe(true)
    await waitFor(() => container.textContent.includes("Request failed (502)"))
    expect(results(container)).not.toBeNull()
    expect(levelSummary(container)).toContain("0%")
    expect(container.textContent).not.toContain("Re-running assessment")
    // Focus returns to the button that started the failed re-run.
    await waitFor(() => document.activeElement === buttonNamed(container, "Run again"))
    expect(actions.filter(body => body.action === "assess").length).toBe(0)
  })

  it("returns focus to Run again after a failed re-run under Strict Mode", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("failed", { error: "Request failed (502)." }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render("/portal/frameworks/cis-benchmarks?view=results", true)
    await flush()
    buttonNamed(container, "Run again")!.focus()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => container.textContent.includes("Request failed (502)"))
    await waitFor(() => document.activeElement === buttonNamed(container, "Run again"))
  })

  it("returns focus to Start assessment after a failed first run under Strict Mode", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ history: [], answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("failed", { error: "Request failed (502)." }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render("/portal/frameworks/cis-benchmarks?view=setup", true)
    await flush()
    await waitFor(() => !!buttonNamed(container, "Start assessment") && !buttonNamed(container, "Start assessment")!.disabled)
    buttonNamed(container, "Start assessment")!.focus()
    await act(async () => { buttonNamed(container, "Start assessment")!.click() })
    await waitFor(() => container.textContent.includes("Request failed (502)"))
    await waitFor(() => document.activeElement === buttonNamed(container, "Start assessment"))
  })

  it("replaces the previous results when the re-run completes", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("done", { assessment: fresh }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await flush()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => levelSummary(container).includes("100%"))
    expect(results(container)).not.toBeNull()
    expect(container.textContent).not.toContain("Showing a saved assessment")
  })

  it("enables selection once a fresh run replaces the saved results", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const missing = assessment("run-fresh", "Missing", "2026-10-16T10:00:00Z")
    stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("done", { assessment: missing }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await flush()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => !container.textContent.includes("Showing a saved assessment"))
    const boxes = [...container.querySelectorAll<HTMLInputElement>('[aria-label="Assessment results"] input[type="checkbox"]')]
    expect(boxes.some(box => !box.disabled)).toBe(true)
  })

  it("says so when the saved list cannot be refreshed after a completed run", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("done", { assessment: fresh }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const answer = globalThis.fetch as unknown as (path: string, init?: RequestInit) => Promise<Response>
    // Opening succeeds; the refresh after the run fails.
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (String(init?.body).includes('"workspace-load"')) return Response.json({ error: "Storage is busy." }, { status: 500 })
      return answer(path, init)
    }))
    const { container } = render()
    await flush()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => container.textContent.includes("could not be refreshed"))
    expect(levelSummary(container)).toContain("100%")
  })
})

describe("opening the page around a running assessment", () => {
  const jobPack = { jobId: "job-1", reference, policies: [policy] }

  it("opens with one workspace-open call that answers the workspace and the running job together", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { state, actions } = stubService({ history: [], answer: body => {
      // The job saved its results and finished while main read the workspace.
      if (body.action === "running-job") { state.current = workspace([fresh]); return { body: { jobId: null } } }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await flush()
    expect(actions.filter(body => body.action === "workspace-open")).toHaveLength(1)
    expect(actions.some(body => body.action === "workspace-load" || body.action === "running-job")).toBe(false)
    expect(results(container)).not.toBeNull()
    expect(levelSummary(container)).toContain("100%")
  })

  it("retries a failed running-job lookup and then follows the run", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    let lookups = 0
    stubService({ history: [], answer: body => {
      if (body.action === "running-job") return ++lookups === 1 ? { status: 503, body: { error: "Busy." } } : { body: jobPack }
      if (body.action === "assess-status") return { body: snapshot("reading") }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await waitFor(() => container.textContent.includes("Reading tenant policies"))
    expect(lookups).toBe(2)
    expect(container.textContent).not.toContain("Could not check for a running assessment")
  })

  it("says so with Retry when the running-job lookup fails, instead of showing setup silently", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    let lookups = 0
    stubService({ history: [], answer: body => {
      if (body.action === "running-job") return ++lookups === 1 ? { status: 404, body: { error: "Not found." } } : { body: jobPack }
      if (body.action === "assess-status") return { body: snapshot("reading") }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await flush()
    const notice = [...container.querySelectorAll('[role="alert"]')].find(item => item.textContent?.includes("Could not check for a running assessment"))
    expect(notice).toBeDefined()
    await act(async () => { buttonNamed(notice as HTMLElement, "Retry")!.click() })
    await waitFor(() => container.textContent.includes("Reading tenant policies"))
    expect(container.textContent).not.toContain("Could not check for a running assessment")
  })

  it("shows Connecting, not 0 of 0 policies read, before the tenant policy list arrives", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ history: [], answer: body => {
      if (body.action === "running-job") return { body: jobPack }
      if (body.action === "assess-status") return { body: { ...snapshot("reading"), read: 0, total: 0 } }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await waitFor(() => container.textContent.includes("Connecting to the tenant"))
    expect(container.textContent).not.toContain("0 of 0 policies read")
  })

  it("applies a followed run to the pack of that run, not to a different pack in the workspace", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const otherReference = "other-os 1.0.0 Level 1"
    const other = { ...assessment("run-other", "Present", "2026-10-16T11:00:00Z"), reference: otherReference }
    let polls = 0
    const { state } = stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: "job-1", reference: otherReference, policies: [policy] } }
      if (body.action === "assess-status") { polls += 1; return { body: polls === 1 ? snapshot("reading") : snapshot("done", { assessment: other }) } }
      return { status: 500, body: { error: "unexpected" } }
    } })
    state.current = { ...state.current, reference: "synthetic-os 9.9.9 Level 1" }
    const { container } = render()
    await waitFor(() => levelSummary(container).includes("100%"))
    expect(container.textContent).not.toContain("different policy pack")
  })
})

describe("finding filters", () => {
  it("are view only on saved results and stay in place when the results are re-run", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { actions } = stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("done", { assessment: fresh }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const { container } = render()
    await flush()
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search findings"]')!
    const before = actions.length
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
      setValue.call(search, "no such setting")
      search.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await flush()
    expect(container.textContent).toContain("No findings match the search.")
    expect(actions.slice(before).some(body => String(body.action) !== "workspace-load")).toBe(false)
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => levelSummary(container).includes("100%"))
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search findings"]')!.value).toBe("no such setting")
    expect(container.textContent).toContain("No findings match the search.")
  })
})

describe("checking again for a running assessment", () => {
  it("does not let a late Retry replace a fresh run's results or keep its selection on saved results", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const newer = assessment("run-fresh", "Missing", "2026-10-16T10:00:00Z")
    let opens = 0
    let releaseRetry!: () => void
    const retryGate = new Promise<void>(resolve => { releaseRetry = resolve })
    const { actions } = stubService({ answer: body => {
      if (body.action === "running-job") return ++opens === 1 ? { status: 404, body: { error: "Not found." } } : { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") return { body: snapshot("done", { assessment: newer }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    const answer = globalThis.fetch as unknown as (path: string, init?: RequestInit) => Promise<Response>
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (String(init?.body).includes('"workspace-open"') && opens >= 1) await retryGate
      return answer(path, init)
    }))
    const { container } = render()
    await flush()
    const notice = [...container.querySelectorAll('[role="alert"]')].find(item => item.textContent?.includes("Could not check for a running assessment"))
    expect(notice).toBeDefined()
    // Retry is still waiting for main when a fresh run finishes and a finding is selected.
    await act(async () => { buttonNamed(notice as HTMLElement, "Retry")!.click() })
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => !container.textContent.includes("Showing a saved assessment") && !buttonNamed(container, "Re-running"))
    expect(container.textContent).not.toContain("Could not check for a running assessment")
    const box = container.querySelector<HTMLInputElement>('[aria-label="Assessment results"] input[type="checkbox"]')!
    expect(box.disabled).toBe(false)
    await act(async () => { box.click() })
    expect(box.checked).toBe(true)
    releaseRetry()
    await flush()
    // The saved assessment is older than the fresh results on screen, so it does not replace them.
    expect(container.textContent).not.toContain("Showing a saved assessment")
    expect(container.querySelector<HTMLInputElement>('[aria-label="Assessment results"] input[type="checkbox"]')!.checked).toBe(true)
    const plan = buttonNamed(container, "Fix 1 selected")
    expect(plan?.disabled).toBe(false)
    expect(actions.filter(body => body.action === "workspace-open").length).toBe(2)
  })
})

describe("a late workspace-open answer", () => {
  /** Opening fails once, so a notice offers Retry; the Retry answer names job A and is held until released. */
  function staleRetrySetup(statusFor: (jobId: unknown) => Answer) {
    let opens = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { actions } = stubService({ answer: body => {
      if (body.action === "running-job") return ++opens === 1 ? { status: 404, body: { error: "Not found." } } : { body: { jobId: "job-a", reference, policies: [policy] } }
      if (body.action === "assess-start") return { body: { jobId: "job-b" } }
      if (body.action === "assess-status") return statusFor(body.jobId)
      return { status: 500, body: { error: "unexpected" } }
    } })
    const answer = globalThis.fetch as unknown as (path: string, init?: RequestInit) => Promise<Response>
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (String(init?.body).includes('"workspace-open"') && opens >= 1) await gate
      return answer(path, init)
    }))
    return { actions, release }
  }
  async function retryThenRunAgain(container: HTMLElement) {
    const notice = [...container.querySelectorAll('[role="alert"]')].find(item => item.textContent?.includes("Could not check for a running assessment"))
    await act(async () => { buttonNamed(notice as HTMLElement, "Retry")!.click() })
    await act(async () => { buttonNamed(container, "Run again")!.click() })
  }

  it("does not take over a run started after it was sent", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { actions, release } = staleRetrySetup(jobId => ({ body: { ...snapshot("reading"), jobId } }))
    const { container } = render()
    await flush()
    await retryThenRunAgain(container)
    await waitFor(() => container.textContent.includes("Re-running assessment: reading tenant policies"))
    release()
    await flush()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)) })
    const polled = actions.filter(body => body.action === "assess-status").map(body => body.jobId)
    expect(polled.length).toBeGreaterThan(1)
    expect(polled.every(jobId => jobId === "job-b")).toBe(true)
    expect(container.textContent).toContain("Re-running assessment: reading tenant policies")
  })

  it("does not revert newer results to the run it names", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const older = assessment("run-a", "Missing", "2026-10-15T12:00:00Z")
    const { actions, release } = staleRetrySetup(jobId => ({ body: snapshot("done", { jobId, assessment: jobId === "job-a" ? older : fresh }) }))
    const { container } = render()
    await flush()
    await retryThenRunAgain(container)
    await waitFor(() => levelSummary(container).includes("100%"))
    release()
    await flush()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)) })
    expect(levelSummary(container)).toContain("100%")
    expect(actions.some(body => body.action === "assess-status" && body.jobId === "job-a")).toBe(false)
  })

  it("does not show a failure of its fallback read once a newer run started", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ answer: body => {
      if (body.action === "running-job") return { status: 404, body: { error: "Not found." } }
      if (body.action === "assess-start") return { body: { jobId: "job-b" } }
      if (body.action === "assess-status") return { body: snapshot("done", { jobId: body.jobId, assessment: fresh }) }
      return { status: 500, body: { error: "unexpected" } }
    } })
    // The second workspace-load is the fallback of Retry; it is held, then fails.
    let loads = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const answer = globalThis.fetch as unknown as (path: string, init?: RequestInit) => Promise<Response>
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (String(init?.body).includes('"workspace-load"') && ++loads === 2) {
        await gate
        return Response.json({ error: "Stale fallback failure." }, { status: 500 })
      }
      return answer(path, init)
    }))
    const { container } = render()
    await flush()
    await retryThenRunAgain(container)
    await waitFor(() => levelSummary(container).includes("100%"))
    release()
    await flush()
    expect(container.textContent).not.toContain("Stale fallback failure")
    expect(levelSummary(container)).toContain("100%")
  })
})

describe("saved results are read-only", () => {
  it("keeps remediation off in the panel itself, even with deviating findings selected", async () => {
    const { CisRemediationPanel } = await import("../../src/renderer/features/cis-remediation/CisRemediationPanel")
    const container = document.createElement("div")
    document.body.appendChild(container)
    containers.push(container)
    const root = createRoot(container)
    roots.push(root)
    const tenant = { id: "local", name: "Synthetic tenant", credentials: { tenantId, appId: "22222222-2222-2222-2222-222222222222" } }
    act(() => { root.render(createElement(CisRemediationPanel, { tenant: tenant as never, assessment: saved as never, policies: [policy] as never, reference, selectedKeys: new Set(["0:0"]), onPlanned: () => undefined, readOnly: true })) })
    const buttons = [...container.querySelectorAll("button")]
    expect(buttons.length).toBeGreaterThan(0)
    expect(buttons.every(item => item.disabled)).toBe(true)
  })

  it("keeps exception removal off until a fresh run, and hides the advanced deployment option", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { state, actions } = stubService({})
    state.current = { ...state.current, exceptions: [{ id: "exception-1", benchmark: "synthetic-os", version: "9.9.9", level: 1, policyName: "Synthetic policy", settingId: "synthetic_setting", owner: "Owner", reason: "Reason", expiresOn: "2099-01-01", createdAt: "2026-10-01T00:00:00Z" }] } as typeof state.current
    const { container } = render()
    await flush()
    const remove = [...container.querySelectorAll('[aria-label="CIS readiness"] button')].find(item => item.textContent === "Remove") as HTMLButtonElement | undefined
    expect(remove).toBeDefined()
    expect(remove!.disabled).toBe(true)
    await act(async () => { remove!.click() })
    await flush()
    expect(actions.some(body => body.action === "workspace-cis-exception-remove")).toBe(false)
    expect(buttonNamed(container, "Deploy whole benchmark policies")).toBeUndefined()
  })
})

describe("an unreadable saved workspace", () => {
  it("offers Reset workspace, and resetting leaves a working empty workspace", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { actions } = stubService({ unreadable: true })
    const { container } = render()
    await flush()
    const notice = container.querySelector('[role="alert"][aria-label="Saved workspace cannot be read"]')
    expect(notice).not.toBeNull()
    await act(async () => { buttonNamed(notice as HTMLElement, "Reset workspace")!.click() })
    await flush()
    expect(confirmCalls[0]).toMatchObject({ title: "Reset workspace?", confirmLabel: "Reset workspace", destructive: true })
    expect(actions.some(body => body.action === "workspace-delete")).toBe(true)
    expect(container.querySelector('[aria-label="Saved workspace cannot be read"]')).toBeNull()
    expect(container.querySelector("#cis-delivered-title")).not.toBeNull()
    expect(container.querySelector('[aria-label="Saved assessment history"]')).not.toBeNull()
  })
})

describe("Run again from a saved assessment of another pack", () => {
  // An older saved run of pack A, while the workspace holds pack B with the newest run.
  const olderReference = "synthetic-os 9.9.8 Level 1"
  const olderPolicy = { ...policy, name: "Older synthetic policy", provenance: { ...policy.provenance, version: "9.9.8" } }
  const older = { ...assessment("run-older", "Missing", "2026-10-10T10:00:00Z"), reference: olderReference, findings: assessment("run-older", "Missing", "").findings.map(finding => ({ ...finding, policyName: "Older synthetic policy" })) }
  const rerun = { ...older, runId: "run-rerun", assessedAt: "2026-10-20T10:00:00Z" }

  it("assesses the saved run's pack and makes it the loaded pack openly", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const { state, actions } = stubService({ answer: body => {
      if (body.action === "running-job") return { body: { jobId: null } }
      if (body.action === "assess-start") return { body: { jobId: "job-1" } }
      if (body.action === "assess-status") {
        // Main records a finished run and makes its pack the workspace's pack (recordAssessment).
        state.current = { ...state.current, policies: [olderPolicy], reference: olderReference, history: [{ assessment: rerun, policies: [olderPolicy] }, ...state.current.history] }
        return { body: snapshot("done", { assessment: rerun }) }
      }
      return { status: 500, body: { error: "unexpected" } }
    } })
    state.current = { ...state.current, history: [...state.current.history, { assessment: older, policies: [olderPolicy] }] }
    const { container } = render()
    await flush()
    const header = () => container.querySelector('[aria-label="Results header"]')?.textContent ?? ""
    expect(header()).toContain("9.9.9")
    await act(async () => { buttonNamed(container, "CIS Benchmarks ›")!.click() })
    await act(async () => { buttonNamed(container, "Saved assessments")!.click() })
    const views = [...container.querySelectorAll("button")].filter(item => item.textContent === "View read-only")
    await act(async () => { views[1]!.click() })
    await flush()
    expect(header()).toContain("9.9.8")
    // Viewing the saved run saves nothing, and the page says before the run which pack Run again
    // assesses and which loaded pack it replaces, once, in the results header only.
    expect(actions.some(body => body.action === "workspace-save")).toBe(false)
    const notice = "Showing a saved assessment. Run again to get current evidence and to select, exclude or remediate findings. Run again assesses the pack of this saved assessment and makes it the loaded pack in place of synthetic-os 9.9.9 Level 1."
    expect(header()).toContain(notice)
    expect(container.textContent!.split("Showing a saved assessment").length - 1).toBe(1)
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await waitFor(() => !container.querySelector('[aria-label="Assessment in progress"]') && header().includes("9.9.8") && !header().includes("Showing a saved assessment"))
    await flush()
    // Fresh results keep the selection controls: an enabled Select all deviating and enabled checkboxes.
    expect(buttonNamed(container, "Select all deviating (1)")?.disabled).toBe(false)
    expect(container.textContent).not.toContain("Read-only. Run again to select findings.")
    expect([...container.querySelectorAll<HTMLInputElement>('[aria-label="Assessment results"] input[type="checkbox"]')].every(box => !box.disabled)).toBe(true)
    const start = actions.find(body => body.action === "assess-start")
    expect(start?.reference).toBe(olderReference)
    expect((start!.policies as { name: string }[])[0]?.name).toBe("Older synthetic policy")
    // The step 1 Loaded line names the pack that was assessed, which is now the workspace's pack.
    await act(async () => { buttonNamed(container, "New assessment")!.click() })
    expect(container.querySelector('[aria-labelledby="cis-delivered-title"]')?.textContent).toContain("Loaded: synthetic-os 9.9.8 Level 1, 1 policy.")
    expect(state.current.reference).toBe(olderReference)
    // The page saves the pack it shows, never one the saved view did not show.
    expect(actions.filter(body => body.action === "workspace-save").map(body => body.reference)).toEqual([olderReference])
  })

  it("names no replaced pack for a saved run of the pack that is loaded", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService({ history: [fresh, saved] })
    const { container } = render()
    await flush()
    await act(async () => { buttonNamed(container, "CIS Benchmarks ›")!.click() })
    await act(async () => { buttonNamed(container, "Saved assessments")!.click() })
    const views = [...container.querySelectorAll("button")].filter(item => item.textContent === "View read-only")
    await act(async () => { views[1]!.click() })
    await flush()
    const header = container.querySelector('[aria-label="Results header"]')?.textContent ?? ""
    expect(header).toContain("Showing a saved assessment. Run again to get current evidence")
    expect(header).not.toContain("in place of")
  })
})

const hubBenchmark = { id: "synthetic-os", name: "Synthetic OS", version: "9.9.9", levels: [1] }
const reviewFindings = (container: HTMLElement) => [...container.querySelectorAll("button")].find(button => button.textContent.trim() === "Review findings")

it("opens only the hub and routes through a saved result to the manual steps for one finding", async () => {
  appInfo.mockResolvedValue({ internalCisBenchmarks: false })
  stubService({ answer: body => body.action === "cis-catalog"
    ? { body: { benchmarks: [hubBenchmark] } }
    : { body: { jobId: null } } })
  const { container } = render("/portal/frameworks/cis-benchmarks")
  await waitFor(() => !!reviewFindings(container))
  expect(container.querySelector("footer details")?.hasAttribute("open")).toBe(true)
  expect(container.querySelector("#cis-results-header, #cis-delivered-title, [aria-label='CIS Benchmarks progress']")).toBeNull()
  expect(buttonNamed(container, "View read-only")).toBeUndefined()
  await act(async () => reviewFindings(container)!.click())
  await waitFor(() => !!buttonNamed(container, "Manual steps"))
  expect(buttonNamed(container, "Run again")?.disabled).toBe(false)
  expect(buttonNamed(container, "Fix")).toBeUndefined()
  await act(async () => buttonNamed(container, "Manual steps")!.click())
  await waitFor(() => !!container.querySelector("#hub-manual"))
  expect(document.activeElement).toBe(container.querySelector("#hub-manual"))
  expect(container.querySelector("#hub-manual")?.closest("details")?.open).toBe(true)
  await act(async () => buttonNamed(container, "Back to results")!.click())
  await waitFor(() => !container.querySelector("#hub-detail"))
  expect(document.activeElement?.id).toBe("finding-0:0")
})

it("returns from the hub to all open findings of the live run and opens another pack read-only", async () => {
  appInfo.mockResolvedValue({ internalCisBenchmarks: false })
  const live = assessment("live", "Missing", "2026-10-17T10:00:00Z")
  const other = { ...saved, reference: "synthetic-os 9.9.8 Level 1" }
  const { state } = stubService({ answer: body => {
    if (body.action === "cis-catalog") return { body: { benchmarks: [hubBenchmark, { ...hubBenchmark, version: "9.9.8" }] } }
    if (body.action === "assess-start") return { body: { jobId: "job-1" } }
    if (body.action === "assess-status") {
      state.current = workspace([live, other])
      state.current.history[1]!.policies = [{ ...policy, provenance: { ...policy.provenance, version: "9.9.8" } }]
      return { body: snapshot("done", { assessment: live }) }
    }
    return { body: { jobId: null } }
  } })
  const { container } = render()
  await waitFor(() => !!buttonNamed(container, "Run again"))
  await act(async () => buttonNamed(container, "Run again")!.click())
  await waitFor(() => !!buttonNamed(container, "Fix"))
  const row = (version: string) => [...container.querySelectorAll("tr")].find(item => item.textContent.includes(version))?.querySelector("button")
  const home = () => act(async () => buttonNamed(container, "CIS Benchmarks ›")!.click())
  const status = container.querySelector<HTMLSelectElement>('select[aria-label="Result"]')!
  await act(async () => { status.value = "Present"; status.dispatchEvent(new Event("change", { bubbles: true })) })
  expect(buttonNamed(container, "Fix")).toBeUndefined()
  await home()
  await act(async () => row("9.9.9")!.click())
  expect(buttonNamed(container, "Fix")?.disabled).toBe(false)
  await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Assessment results"] input[type=checkbox]')!.click())
  expect(buttonNamed(container, "Exclude from score (1)")?.disabled).toBe(false)
  await home()
  await act(async () => row("9.9.8")!.click())
  expect(container.querySelector("#cis-results-header")?.textContent).toContain("9.9.8")
  expect(container.textContent).toContain("Showing a saved assessment")
  expect(buttonNamed(container, "Fix")).toBeUndefined()
})

it("never opens a positional finding from a missing or unspecified run", async () => {
  appInfo.mockResolvedValue({ internalCisBenchmarks: true })
  stubService({ history: [fresh, saved] })
  for (const suffix of ["", "&savedRun=deleted", "&savedRun=run-saved"]) {
    const { container } = render("/portal/frameworks/cis-benchmarks?view=results&finding=0:0" + suffix)
    await flush()
    if (suffix === "&savedRun=run-saved") {
      expect(container.querySelector("#hub-detail")).toBeTruthy()
      expect(container.querySelector("#hub-manual")?.parentElement?.hasAttribute("open")).toBe(true)
      expect(container.querySelector("input[type=checkbox]")).toBeNull()
    } else {
      expect(container.querySelector("#hub-detail")).toBeNull()
      if (suffix) expect(container.textContent).toContain("saved assessment was not found")
    }
  }
})

async function pendingComparison() {
  appInfo.mockResolvedValue({ internalCisBenchmarks: true })
  const before = assessment("before", "Missing", "2026-10-17T10:00:00Z")
  before.findings.push({ ...before.findings[0]!, key: "0:1", settingId: "second", settingIndex: 1 })
  const after = assessment("after", "Present", "2026-10-18T10:00:00Z")
  Object.assign(after.findings[0]!, { observed: [{ policyName: "Example policy", policyId: "example", value: policy.settings[0]!.settingInstance,
    targeting: { state: "configured", targets: [{ kind: "allDevices" }], limitations: [] } }] })
  after.findings.push(before.findings[1]!)
  const { state, actions } = stubService({ answer: body => {
    if (body.action === "cis-catalog") return { body: { benchmarks: [hubBenchmark] } }
    if (body.action === "assess-start") return { body: { jobId: "job-1" } }
    if (body.action === "assess-status") return { body: snapshot("done", { assessment: before }) }
    return { body: { jobId: null } }
  } })
  let checked = false
  let received = false
  const plans: Record<string, unknown>[] = []
  const fixes: Record<string, unknown>[] = []
  const service = globalThis.fetch
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path !== "/api/cis-remediation") return service(path, init)
    const { action } = JSON.parse(String(init?.body))
    if (action === "get" && checked) received = true
    if (action === "fix") fixes.push(JSON.parse(String(init?.body)))
    if (action === "plan") {
      plans.push(JSON.parse(String(init?.body)))
      return Response.json({ deployment: { id: "test" + plans.length } })
    }
    if (action === "preview") return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: "target" } })
    return Response.json({ deployments: [], changeSet: { status: "applied", results: {}, cisCheck: { runId: "after", state: checked ? "checked" : "pending" } } })
  })
  const { container } = render()
  await flush()
  await act(async () => buttonNamed(container, "Run again")!.click())
  await waitFor(() => !!buttonNamed(container, "Fix all 2"))
  await act(async () => buttonNamed(container, "Fix")!.click())
  await waitFor(() => buttonNamed(document.body, "Back up and fix")?.disabled === false)
  const loads = () => actions.filter(body => body.action === "workspace-load").length
  const beforeSubmit = loads()
  await act(async () => buttonNamed(document.body, "Back up and fix")!.click())
  await act(async () => buttonNamed(document.body, "Close")!.click())
  expect(container.textContent).toContain("2 findings to review")
  expect(loads()).toBe(beforeSubmit + 1)
  return { container, plans, fixes, finish: async () => {
    state.current = workspace([after, before])
    checked = true
    await waitFor(() => received, 5500)
  } }
}

it("keeps following a pending comparison, refreshes protected sources and freezes the next open review", async () => {
  const { container, plans, fixes, finish } = await pendingComparison()
  await act(async () => buttonNamed(container, "Fix all 2")!.click())
  await waitFor(() => buttonNamed(document.body, "Back up and fix")?.disabled === false)
  await finish()
  await waitFor(() => buttonNamed(container, "Fix all 2") === undefined && container.textContent.includes("1 finding to review"), 5500)
  expect(container.textContent).toContain("1 finding to review")
  expect(buttonNamed(container, "Fix all 1")).toBeUndefined()
  expect(container.querySelector("footer details")?.hasAttribute("open")).toBe(false)
  expect(container.textContent).not.toContain("Out of date")
  expect(buttonNamed(container, "Fix")).toBeTruthy()
  expect(plans).toHaveLength(2)
  expect(plans[1]).toMatchObject({ runId: "before", selectedFindingKeys: ["0:0", "0:1"] })
  expect(document.querySelectorAll('[role=dialog] fieldset')).toHaveLength(2)
  await act(async () => buttonNamed(document.body, "Back up and fix")!.click())
  expect(fixes[1]).toMatchObject({ id: "test2", contentHash: "content", targetFingerprint: "target" })
})

it("preserves typed exclusion text until the dialog closes and keeps the checked run live through the hub", async () => {
  const { container, finish } = await pendingComparison()
  await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Assessment results"] input[type=checkbox]')!.click())
  await act(async () => buttonNamed(container, "Exclude from score (1)")!.click())
  const owner = () => document.querySelector<HTMLInputElement>("#cis-exclusion input")
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(owner(), "Review owner")
    owner()!.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await finish()
  await flush()
  expect(owner()?.value).toBe("Review owner")
  expect(container.textContent).toContain("2 findings to review")
  await act(async () => buttonNamed(document.body, "Cancel")!.click())
  await waitFor(() => container.textContent.includes("1 finding to review"))
  expect(owner()).toBeNull()
  await act(async () => buttonNamed(container, "CIS Benchmarks ›")!.click())
  await act(async () => reviewFindings(container)!.click())
  expect(buttonNamed(container, "Fix")?.disabled).toBe(false)
  expect(container.textContent).not.toContain("Showing a saved assessment")
})

it("shows the Enterprise portfolio on Pro home", async () => {
  stubService({})
  const { container } = render("/portal/frameworks/cis-benchmarks")
  await flush()
  expect(container.querySelector('details[aria-label="Portfolio"]')).not.toBeNull()
})

it.each(["", "&view=results"])("opens the latest matching result from a tenant link despite a newer draft %s", async suffix => {
  const { state } = stubService({ history: [saved, fresh] })
  state.current.reference = "Other draft"
  const { container } = render("/portal/frameworks/cis-benchmarks?tenant=" + tenantId + "&benchmark=synthetic-os" + suffix)
  await flush()
  expect(levelSummary(container)).toContain("100%")
})

it("shows the current drop outside details", async () => {
  stubService({ history: [saved, { ...fresh, assessedAt: "2026-10-14T10:00:00Z" }] })
  const { container } = render()
  await flush()
  expect([...container.querySelectorAll('[role="alert"]')].some(node => !node.closest("details") && node.textContent?.includes("readiness dropped"))).toBe(true)
})

it("combines status and Level with the current tab and clears them", async () => {
  const { state } = stubService({})
  const policies = [policy, { ...policy, name: "Other", provenance: { ...policy.provenance, level: "Level 2" } }]
  state.current.policies = policies
  state.current.history = [{ policies, assessment: { ...saved, findings: [...saved.findings, { ...fresh.findings[0]!, policyIndex: 1, key: "1:0" }] } }]
  const { container } = render()
  await flush()
  const select = async (label: string, value: string) => {
    const node = container.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!
    await act(async () => { node.value = value; node.dispatchEvent(new Event("change", { bubbles: true })) })
  }
  await select("Filter by level", "2")
  await select("Result", "Missing")
  expect(container.textContent).toContain("0 of 2 findings")
  await act(async () => { buttonNamed(container, "Clear search")!.click() })
  expect(container.textContent).toContain("2 of 2 findings")
  await select("Result", "Present")
  expect(container.textContent).toContain("1 of 2 findings")
  await act(async () => { buttonNamed(container, "Group by policy")!.click() })
  expect(buttonNamed(container, "Group by policy")?.getAttribute("aria-pressed")).toBe("true")
})

it("keeps the publisher source link on the hub", async () => {
  stubService({})
  const { container } = render("/portal/frameworks/cis-benchmarks")
  await flush()
  expect(container.querySelector('a[href="https://www.cisecurity.org/benchmark/intune"]')).not.toBeNull()
})

it("resolves legacy readiness keys without using the newest unrelated pack", async () => {
  const { state } = stubService({ history: [fresh, saved] })
  state.current.history[0]!.assessment = { ...fresh, reference: "other 9.9.9 Level 1" }
  const { container } = render("/portal/frameworks/cis-benchmarks?tenant=" + tenantId + "&signal=cis-readiness:1:synthetic-os:9-9-9")
  await flush()
  expect(levelSummary(container)).toContain("0%")
  expect(levelSummary(container)).not.toContain("100%")
})

describe("visible CIS actions", () => {
  async function freshResults(options: { sibling?: "Present" | "Missing"; duplicate?: boolean; splitDuplicate?: boolean; excluded?: boolean } = {}) {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const pack = [policy, { ...policy, name: "Second policy", provenance: { ...policy.provenance, level: "Level 2" } }]
    const run = assessment("visible", "Missing", "2026-10-17T10:00:00Z")
    const first = run.findings[0]!
    run.findings.push({ ...first, key: "1:0", policyIndex: 1, policyName: "Second policy", settingId: "another_setting" })
    Object.assign(run.findings[1]!, { status: "Different", observed: [{ policyName: "Example", policyId: "example", value: first.recommended }] })
    if (options.sibling) {
      const sibling = { ...first, key: "0:1", settingIndex: 1, settingId: "sibling", status: options.sibling }
      if (sibling.status === "Present") Object.assign(sibling, { observed: [{ policyName: "Assigned", policyId: "assigned", value: first.recommended,
        targeting: { state: "configured", targets: [{ kind: "allDevices" }], limitations: [] } }] })
      run.findings.push(sibling)
      pack[0] = { ...policy, settings: [...policy.settings, policy.settings[0]!] }
    }
    if (options.duplicate) {
      pack.push(policy)
      run.findings.push({ ...first, key: "2:0", policyIndex: 2 })
      if (options.splitDuplicate) Object.assign(run.findings[2]!, { status: "Different", observed: run.findings[1]!.observed })
    }
    const { state } = stubService({ answer: body => {
      if (body.action === "assess-start") return { body: { jobId: "job" } }
      if (body.action === "assess-status") return { body: snapshot("done", { assessment: run, packPolicies: pack.length }) }
      return { body: { jobId: null } }
    } })
    Object.assign(state.current, { policies: pack, history: [{ assessment: run, policies: pack }],
      work: { version: 1, entries: { [JSON.stringify(["synthetic-os", "9.9.9", 2, "another_setting"])]: { owner: "Owner", due: "", note: "" } } },
      exceptions: options.excluded ? [{ id: "ex", benchmark: "synthetic-os", version: "9.9.9", level: 1, policyName: policy.name, settingId: first.settingId,
        owner: "Owner", reason: "Accepted", expiresOn: "2099-01-01", createdAt: "2026-10-01T12:00:00Z" }] : [] })
    const service = globalThis.fetch
    const plans: Record<string, unknown>[] = []
    const batches: Record<string, unknown>[] = []
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      if (body.action === "workspace-cis-exception-add-batch") {
        batches.push(body)
        return Response.json({ workspace: state.current, results: [{ ok: true, exceptionId: "ex" }] })
      }
      if (path !== "/api/cis-remediation") return service(path, init)
      if (body.action === "plan") { plans.push(body); return Response.json({ deployment: { id: "test" } }) }
      if (body.action === "preview") return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: "target" } })
      return Response.json({ deployments: [] })
    })
    const { container } = render()
    await flush()
    const click = async (label: string) => {
      const button = buttonNamed(container, label)
      expect(button?.disabled, label).toBe(false)
      await act(async () => button!.click())
    }
    await click("Run again")
    await waitFor(() => !!container.querySelector('[aria-label="Assessment results"] input[type=checkbox]'))
    const change = async (label: string, value: string) => {
      const field = container.querySelector<HTMLInputElement | HTMLSelectElement>('[aria-label="' + label + '"]')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value)
        field.dispatchEvent(new Event(field instanceof HTMLInputElement ? "input" : "change", { bubbles: true }))
      })
    }
    const review = async (label: string, keys: string[]) => {
      await click(label)
      await waitFor(() => plans.length > 0)
      const rows = [...document.querySelectorAll('[role=dialog] fieldset')].map(row => row.querySelector("input")?.name)
      expect(rows).toEqual(keys)
      expect(plans[0]).toMatchObject({ runId: "visible", selectedFindingKeys: keys })
    }
    return { container, click, change, review, plans, batches }
  }

  it.each(["Level", "status", "search", "With owner", "grouping"])("matches button, dialog and plan for %s", async mode => {
    const { click, change, review, plans } = await freshResults()
    if (mode === "Level") await change("Filter by level", "2")
    if (mode === "status") await change("Result", "Different")
    if (mode === "search") await change("Search findings", "another_setting")
    if (mode === "With owner") await click("With owner1")
    if (mode === "grouping") {
      await click("Group by policy")
      await click("All settings2")
      await change("Filter by level", "2")
      await change("Result", "Different")
      await change("Search findings", "another_setting")
    }
    await review("Fix 1 shown", ["1:0"])
    await change("Result", "Missing")
    expect(document.querySelector('[role=dialog] fieldset input')?.getAttribute("name")).toBe("1:0")
    expect(plans).toHaveLength(1)
  })

  it("omits a hidden selection from Fix and keeps both duplicate keys distinct", async () => {
    const { container, click, change, review } = await freshResults({ duplicate: true })
    await click("Select all deviating (3)")
    await change("Filter by level", "1")
    expect(container.textContent).toContain("3 selected, 1 hidden")
    expect(buttonNamed(container, "Exclude from score (1)")).toBeDefined()
    await review("Fix 2 selected", ["0:0", "2:0"])
  })

  it("keeps Fix and whole-policy planning off Manual checks and ignores active exclusions", async () => {
    const { container, click, review } = await freshResults({ excluded: true })
    await click("Select all deviating (2)")
    await click("Manual checks0")
    expect([...container.querySelectorAll("button")].some(b => b.textContent?.startsWith("Fix"))).toBe(false)
    expect(buttonNamed(container, "Deploy whole benchmark policies")).toBeUndefined()
    await click("Open2")
    await review("Fix 1 selected", ["1:0"])
  })

  it("blocks an exclusion that would also cover a hidden duplicate", async () => {
    const { click, container, change } = await freshResults({ duplicate: true, splitDuplicate: true })
    await click("Select all deviating (3)")
    await change("Result", "Missing")
    expect(buttonNamed(container, "Fix 1 selected")?.disabled).toBe(false)
    expect(buttonNamed(container, "Exclude from score (0)")?.disabled).toBe(true)
    expect(container.textContent).toContain("A hidden finding shares this exclusion")
  })

  it("returns from a single finding to all results when a sibling is hidden", async () => {
    const { click, container } = await freshResults({ sibling: "Present" })
    await click("Select all deviating (2)")
    await act(async () => container.querySelector<HTMLElement>('summary[id^="finding-"]')!.click())
    await waitFor(() => !!container.querySelector("#hub-detail"))
    await click("Show all findings")
    await waitFor(() => !container.querySelector("#hub-detail"))
    expect(buttonNamed(container, "Deploy whole benchmark policies")?.disabled).toBe(false)
  })

  it("explains whole-policy deployment when Open hides a passing setting", async () => {
    const { click, container } = await freshResults({ sibling: "Present" })
    await click("Select all deviating (2)")
    expect(buttonNamed(container, "Deploy whole benchmark policies")).toBeUndefined()
    expect(container.textContent).toContain("Show all findings to deploy whole policies")
    await click("Show all findings")
    expect(buttonNamed(container, "Deploy whole benchmark policies")?.disabled).toBe(false)
  })

  it("explains why an excluded setting blocks whole-policy deployment", async () => {
    const { click, container } = await freshResults({ sibling: "Missing", excluded: true })
    await click("Select all deviating (3)")
    expect(container.textContent).toContain("A selected policy contains an excluded setting.")
    expect(buttonNamed(container, "Deploy whole benchmark policies")).toBeUndefined()
    await click("All settings3")
    expect(buttonNamed(container, "Deploy whole benchmark policies")).toBeUndefined()
  })

  it("names the unselected visible duplicate covered by one exclusion", async () => {
    const { click, container } = await freshResults({ duplicate: true, splitDuplicate: true })
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Assessment results"] input[type=checkbox]')!.click())
    await click("Exclude from score (1)")
    const dialog = document.querySelector('[role=dialog]')!
    expect(dialog.textContent).toContain("Exclude 2 findings from the score")
    const rows = [...dialog.querySelectorAll("li")].map(row => row.textContent)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain("Missing")
    expect(rows[1]).toContain("Different")
    expect(rows.every(label => label?.includes("Synthetic policy"))).toBe(true)
  })

  it("plans only visible policies after a selection becomes hidden", async () => {
    const { click, change, plans } = await freshResults()
    await click("Select all deviating (2)")
    await change("Result", "Missing")
    await click("Deploy whole benchmark policies")
    expect(plans[0]?.selectedPolicyIndexes).toEqual([0])
  })

  it("excludes only visible selections and keeps the remaining selection", async () => {
    const { container, click, change, batches } = await freshResults()
    await click("Select all deviating (2)")
    await change("Result", "Different")
    await click("Exclude from score (1)")
    const form = document.querySelector<HTMLFormElement>("#cis-exclusion")!
    await act(async () => {
      for (const [index, input] of [...form.querySelectorAll("input")].entries()) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, ["Owner", "2099-01-01", "Accepted"][index])
        input.dispatchEvent(new Event("input", { bubbles: true }))
      }
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    })
    expect(batches[0]?.items).toEqual([expect.objectContaining({ settingId: "another_setting" })])
    expect(container.textContent).toContain("1 selected, 1 hidden")
  })
})

it("explains the Intune role requirement to an Enterprise user without offering an upgrade", async () => {
  vi.mocked(useTenantPlan).mockReturnValue("msp")
  vi.stubGlobal("navigator", { platform: "Win32" })
  vi.stubGlobal("tenuvault", { backups: {
    effectiveAccess: async () => ({ governed: true, available: true, rights: { restore: ["entra"] } }),
    onAccessChanged: () => () => {},
  } })
  try {
    stubService({})
    const { container } = render()
    await flush()
    expect(container.querySelector("#hub-findings + p")?.textContent).toContain("Requires Restore Operator")
    expect(container.textContent).not.toContain("Enterprise can fix settings directly in Intune.")
  } finally {
    vi.mocked(useTenantPlan).mockReturnValue("pro")
  }
})
