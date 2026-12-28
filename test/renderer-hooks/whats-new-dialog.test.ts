import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { WhatsNewState } from "../../src/shared/ipc"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ whatsNew: vi.fn(), markSeen: vi.fn(), openExternal: vi.fn(async () => undefined) }))

vi.mock("@desktop/lib/bridge", () => ({
  bridge: {
    updates: { whatsNew: mocks.whatsNew, markWhatsNewSeen: mocks.markSeen },
    app: { openExternal: mocks.openExternal },
  },
}))

import { WhatsNewAnnouncement, WhatsNewDialog, WhatsNewEntries, WhatsNewEntryNotes } from "../../src/renderer/components/WhatsNewDialog"
import { WhatsNewProvider } from "../../src/renderer/lib/whats-new"

const entry = (seen: boolean) => ({
  version: "0.3.1",
  channel: "stable" as const,
  title: "0.3.1",
  publishedAt: "2026-10-21T14:15:11Z",
  url: "https://github.com/ugurkocde/TenuVault/releases/tag/v0.3.1",
  changes: [{ text: "Add the thing", url: "https://github.com/ugurkocde/TenuVault/pull/200", reference: "#200" }],
  issues: [],
  unseen: !seen,
  installed: true,
})

const stateWith = (announceStable: boolean): WhatsNewState => ({
  currentVersion: "0.3.1",
  lastSeenVersion: announceStable ? "0.3.0" : "0.3.1",
  entries: [entry(!announceStable)],
  hasUnseen: announceStable,
  maintenanceOnly: false,
  announceStable,
  error: null,
})

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  mocks.whatsNew.mockReset()
  mocks.markSeen.mockReset()
})

async function render(state: WhatsNewState) {
  mocks.whatsNew.mockResolvedValue(state)
  mocks.markSeen.mockResolvedValue({ ...state, hasUnseen: false, announceStable: false, entries: state.entries.map((item) => ({ ...item, unseen: false })) })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(createElement(WhatsNewProvider, null, createElement(WhatsNewAnnouncement))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container
}

describe("What's new announcement", () => {
  it("opens without the shared dialog entrance animation", async () => {
    await render(stateWith(true))
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.className).not.toContain("animate-in")
    expect(dialog.className).not.toContain("zoom-in-95")
    expect(dialog.className).not.toContain("slide-in-from-left-1/2")
    expect(document.body.innerHTML).not.toContain("animate-in")
  })

  it("opens once for an unseen stable release and marks it seen on close", async () => {
    await render(stateWith(true))
    expect(document.body.textContent).toContain("What's new")
    expect(document.body.textContent).toContain("Add the thing")
    expect(document.body.textContent).toContain("Version 0.3.1")

    const done = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "Done")!
    await act(async () => { done.click() })
    expect(mocks.markSeen).toHaveBeenCalledTimes(1)
  })

  it("hides releases newer than the installed build from the dialog list", async () => {
    const state: WhatsNewState = {
      currentVersion: "0.3.0",
      lastSeenVersion: "0.3.0",
      entries: [{ ...entry(true), version: "0.3.2", installed: false }, { ...entry(true), version: "0.3.0" }],
      hasUnseen: false,
      maintenanceOnly: false,
      announceStable: false,
      error: null,
    }
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => root.render(createElement(WhatsNewEntries, { state })))
    expect(container.textContent).toContain("Version 0.3.0")
    expect(container.textContent).not.toContain("Version 0.3.2")
  })

  it("shows one line when all recent builds were maintenance updates", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    act(() => root.render(createElement(WhatsNewEntries, { state: { ...stateWith(false), entries: [], maintenanceOnly: true } })))
    expect(container.textContent).toBe("Recent builds were maintenance updates.")
  })

  it("calls a pending update without notes a maintenance update, but not one that resolves issues", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    act(() => root.render(createElement(WhatsNewEntryNotes, { entry: { ...entry(true), changes: [] } })))
    expect(container.textContent).toContain("Maintenance update.")
    act(() => root.render(createElement(WhatsNewEntryNotes, { entry: { ...entry(true), changes: [], issues: [{ text: "Backups stall", url: null, reference: null }] } })))
    expect(container.textContent).toContain("Backups stall")
    expect(container.textContent).not.toContain("Maintenance update.")
  })

  it("does not mark the version seen when the notes failed to load", async () => {
    const error = "The release notes could not be loaded right now. You can read them on GitHub."
    mocks.whatsNew.mockResolvedValue({
      currentVersion: "0.3.1",
      lastSeenVersion: "0.3.0",
      entries: [entry(true)],
      hasUnseen: false,
      maintenanceOnly: false,
      announceStable: false,
      error,
    } satisfies WhatsNewState)
    mocks.markSeen.mockResolvedValue(stateWith(false))
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => root.render(createElement(WhatsNewProvider, null, createElement(WhatsNewDialog, { open: true, onOpenChange: () => undefined }))))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(document.body.querySelector('p[role="alert"]')?.textContent).toBe(error)

    const done = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "Done")!
    await act(async () => { done.click() })
    expect(mocks.markSeen).not.toHaveBeenCalled()
  })

  it("stays closed when nothing stable is unseen", async () => {
    await render(stateWith(false))
    expect(document.body.textContent).not.toContain("Add the thing")
    expect(mocks.markSeen).not.toHaveBeenCalled()
  })
})
