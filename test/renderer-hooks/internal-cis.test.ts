import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const appInfo = vi.hoisted(() => vi.fn())
const licenseStatus = vi.hoisted(() => vi.fn(async () => ({ marker: "initial", tenants: [] })))
const licenseChanged = vi.hoisted(() => ({ current: null as ((status: unknown) => void) | null }))

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    app: { info: appInfo },
    license: {
      status: licenseStatus,
      onChanged: (callback: (status: unknown) => void) => {
        licenseChanged.current = callback
        return () => { licenseChanged.current = null }
      },
    },
  },
}))

import { refreshInternalCisBenchmarks, resetInternalCisBenchmarks, useInternalCisBenchmarks } from "../../src/renderer/lib/internal-cis"
import { LicenseProvider, useLicense } from "../../src/renderer/lib/license"
import { cachedCisCatalog, clearCisCatalogs, forgetCisCatalog, rememberCisCatalog } from "../../src/renderer/lib/cis-catalog-cache"

const roots: Root[] = []
const containers: HTMLDivElement[] = []

function renderHook(): { result: { current: boolean; licenseStatus: unknown }; unmount: () => void } {
  const result: { current: boolean; licenseStatus: unknown } = { current: false, licenseStatus: null }
  const container = document.createElement("div")
  document.body.appendChild(container)
  containers.push(container)
  let root: Root
  function Probe() {
    result.current = useInternalCisBenchmarks()
    result.licenseStatus = useLicense().status
    return null
  }
  act(() => {
    root = createRoot(container)
    roots.push(root)
    root.render(createElement(LicenseProvider, null, createElement(Probe)))
  })
  return { result, unmount: () => act(() => root.unmount()) }
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

beforeEach(() => {
  resetInternalCisBenchmarks()
  licenseChanged.current = null
  appInfo.mockReset()
  licenseStatus.mockClear()
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  for (const container of containers.splice(0)) container.remove()
  resetInternalCisBenchmarks()
})

describe("useInternalCisBenchmarks", () => {
  it("enables and disables without remounting when the license changes", async () => {
    let internal = false
    appInfo.mockImplementation(async () => ({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: internal }))
    const hook = renderHook()
    await flush()
    expect(hook.result.current).toBe(false)

    internal = true
    await act(async () => { licenseChanged.current?.({ marker: "granted", tenants: [] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(hook.result.current).toBe(true)
    expect(hook.result.licenseStatus).toEqual({ marker: "granted", tenants: [] })

    internal = false
    await act(async () => { licenseChanged.current?.({ marker: "revoked", tenants: [] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(hook.result.licenseStatus).toEqual({ marker: "revoked", tenants: [] })
    expect(hook.result.current).toBe(false)
    hook.unmount()
  })

  it("returns fresh authorization for local actions and fails closed on errors", async () => {
    appInfo.mockResolvedValue({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: true })
    const hook = renderHook()
    await flush()
    expect(hook.result.current).toBe(true)

    appInfo.mockResolvedValue({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: false })
    let fresh = true
    await act(async () => { fresh = await refreshInternalCisBenchmarks() })
    expect(fresh).toBe(false)
    await flush()
    expect(hook.result.current).toBe(false)

    appInfo.mockRejectedValue(new Error("bridge unavailable"))
    await act(async () => { fresh = await refreshInternalCisBenchmarks() })
    expect(fresh).toBe(false)
    hook.unmount()
  })

  it("does not let a superseded revocation response fail open", async () => {
    appInfo.mockResolvedValue({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: true })
    await expect(refreshInternalCisBenchmarks()).resolves.toBe(true)

    const releases: Array<(value: unknown) => void> = []
    appInfo.mockImplementation(() => new Promise((resolve) => { releases.push(resolve) }))
    const first = refreshInternalCisBenchmarks()
    const second = refreshInternalCisBenchmarks()
    releases[0]!({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: false })
    await expect(first).resolves.toBe(false)
    releases[1]!({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: false })
    await expect(second).resolves.toBe(false)
  })

  it("does not let an older successful response replace a newer revocation", async () => {
    let releaseFirst!: (value: unknown) => void
    const first = new Promise((resolve) => { releaseFirst = resolve })
    appInfo
      .mockImplementationOnce(() => first)
      .mockResolvedValue({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: false })

    const stale = refreshInternalCisBenchmarks()
    await expect(refreshInternalCisBenchmarks()).resolves.toBe(false)
    releaseFirst({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: true })
    await expect(stale).resolves.toBe(false)
  })
})

describe("useInternalCisBenchmarks across reloads and failed reads", () => {
  const info = (internalCisBenchmarks: boolean) => ({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks })

  it("shows an answer that settled before the screen subscribed", async () => {
    appInfo.mockResolvedValue(info(true))
    await refreshInternalCisBenchmarks()
    // The next read never settles: the screen must still show the answer already in the store.
    appInfo.mockImplementation(() => new Promise(() => undefined))
    const hook = renderHook()
    expect(hook.result.current).toBe(true)
    hook.unmount()
  })

  it("keeps the shown access when a read fails, while the caller of that read is refused", async () => {
    appInfo.mockResolvedValue(info(true))
    const hook = renderHook()
    await flush()
    expect(hook.result.current).toBe(true)
    appInfo.mockRejectedValue(new Error("bridge unavailable"))
    let fresh = true
    await act(async () => { fresh = await refreshInternalCisBenchmarks() })
    await flush()
    expect(fresh).toBe(false)
    expect(hook.result.current).toBe(true)
    hook.unmount()
  })

  it("does not let an older revocation answer override a newer grant", async () => {
    const hook = renderHook()
    let releaseOld!: (value: unknown) => void
    appInfo.mockReset()
    appInfo.mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve })).mockResolvedValue(info(true))
    let stale: Promise<boolean> = Promise.resolve(true)
    await act(async () => { stale = refreshInternalCisBenchmarks() })
    await act(async () => { await refreshInternalCisBenchmarks() })
    expect(hook.result.current).toBe(true)
    await act(async () => { releaseOld(info(false)); await stale })
    await flush()
    expect(hook.result.current).toBe(true)
    await expect(stale).resolves.toBe(false)
    hook.unmount()
  })
})

describe("CIS catalog session cache", () => {
  const catalog = [{ id: "fakebook-os", name: "Fakebook OS", version: "9.9.9", levels: [1, 2] as (1 | 2)[] }]
  afterEach(() => clearCisCatalogs())

  it("keeps the last catalog per tenant in memory and forgets one tenant on request", () => {
    expect(cachedCisCatalog("AAAA")).toBeNull()
    expect(cachedCisCatalog(undefined)).toBeNull()
    rememberCisCatalog("AAAA", catalog)
    rememberCisCatalog("bbbb", [])
    expect(cachedCisCatalog("aaaa")).toEqual(catalog)
    expect(cachedCisCatalog("BBBB")).toEqual([])
    forgetCisCatalog("aaaa")
    expect(cachedCisCatalog("aaaa")).toBeNull()
    expect(cachedCisCatalog("bbbb")).toEqual([])
  })

  it("keeps cached catalogs when the internal claim changes, because CIS Benchmarks does not depend on it", async () => {
    let internal = true
    appInfo.mockImplementation(async () => ({ version: "0", platform: "darwin", trayIconLoaded: false, internalCisBenchmarks: internal }))
    await refreshInternalCisBenchmarks()
    rememberCisCatalog("aaaa", catalog)
    internal = false
    await refreshInternalCisBenchmarks()
    expect(cachedCisCatalog("aaaa")).toEqual(catalog)
  })
})
