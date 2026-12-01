import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import type { PublicChannel } from "../../src/renderer/features/notifications/api"
import { initialSyslogForm, syslogFormIssues, syslogNoteFor, syslogRequest, useSyslogForm, type SyslogForm } from "../../src/renderer/features/notifications/syslog-form"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
})

function renderForm(channel?: PublicChannel): { current: SyslogForm } {
  const result = { current: null as unknown as SyslogForm }
  function Probe() {
    result.current = useSyslogForm(channel)
    return null
  }
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(createElement(Probe)))
  return result
}

const stored: PublicChannel = {
  id: "c1",
  kind: "syslog",
  title: "SIEM",
  enabled: true,
  urlHost: null,
  headerName: null,
  hasSecret: false,
  signRequests: false,
  recipients: [],
  lastDelivery: null,
  syslog: { host: "siem.corp.example", port: 6514, format: "cef", facility: 16, appName: "TenuVault", allowPrivate: true, caCertificates: [{ subject: "CN=Corp CA", notAfter: "2030-01-01T00:00:00.000Z", fingerprint: "AA" }] },
}

describe("syslog channel form", () => {
  it("starts with the defaults: port 6514, CEF, local0, TenuVault, no private address", () => {
    expect(initialSyslogForm()).toEqual({ host: "", port: "6514", format: "cef", facility: 16, appName: "TenuVault", allowPrivate: false, caPem: "", clearCa: false })
  })

  it("is not valid until a host is entered, and then sends every field on add", () => {
    const form = renderForm()
    expect(form.current.valid).toBe(false)
    act(() => form.current.update({ host: "siem.example.net", format: "leef-2.0" }))
    expect(form.current.valid).toBe(true)
    expect(form.current.request()).toEqual({ host: "siem.example.net", port: 6514, format: "leef-2.0", facility: 16, appName: "TenuVault", allowPrivate: false })
  })

  it("asks for the private address confirmation for a private literal and accepts it once given", () => {
    const form = renderForm()
    act(() => form.current.update({ host: "10.1.2.3" }))
    expect(form.current.issues.allowPrivate).toMatch(/private network/)
    expect(form.current.valid).toBe(false)
    act(() => form.current.update({ allowPrivate: true }))
    expect(form.current.issues.allowPrivate).toBeUndefined()
    expect(form.current.valid).toBe(true)
  })

  it("refuses metadata, link-local and malformed hosts right in the form", () => {
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "169.254.169.254", allowPrivate: true }).host).toMatch(/metadata/)
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "fe80::1", allowPrivate: true }).host).toMatch(/Link-local/)
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "siem.example:6514" }).host).toMatch(/Port field/)
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "localhost" }).allowPrivate).toMatch(/this computer/)
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "siem.example", port: "0" }).port).toMatch(/1 to 65535/)
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "siem.example", appName: "Tenu Vault" }).appName).toMatch(/ASCII/)
    expect(syslogFormIssues({ ...initialSyslogForm(), host: "siem.example", caPem: "-----BEGIN PRIVATE KEY-----" }).caPem).toMatch(/private key/)
  })

  it("places a 409 from the main process on the private address field and other errors on the form", () => {
    const form = renderForm()
    act(() => form.current.update({ host: "siem.corp.example" }))
    act(() => form.current.fail(Object.assign(new Error("siem.corp.example (10.0.0.5) is on a private network (RFC 1918)."), { status: 409 })))
    expect(form.current.issues.allowPrivate).toMatch(/10\.0\.0\.5/)
    expect(form.current.formError).toBeNull()
    act(() => form.current.update({ allowPrivate: true }))
    expect(form.current.issues.allowPrivate).toBeUndefined()
    act(() => form.current.fail(Object.assign(new Error("Remove a channel before adding another."), { status: 400 })))
    expect(form.current.formError).toMatch(/Remove a channel/)
  })

  it("sends only what changed on edit, and never resends the stored CA", () => {
    expect(syslogRequest(initialSyslogForm(stored), stored)).toEqual({})
    expect(syslogRequest({ ...initialSyslogForm(stored), port: "10514" }, stored)).toEqual({ port: 10514 })
    expect(syslogRequest({ ...initialSyslogForm(stored), clearCa: true }, stored)).toEqual({ clearCa: true })
    expect(syslogRequest({ ...initialSyslogForm(stored), caPem: "-----BEGIN CERTIFICATE-----x", clearCa: true }, stored)).toEqual({ caPem: "-----BEGIN CERTIFICATE-----x" })
  })

  it("says when an alert depends on a syslog channel that only runs on this computer", () => {
    const channels = [{ id: "s", kind: "syslog" as const, enabled: true }, { id: "w", kind: "webhook" as const, enabled: true }, { id: "off", kind: "syslog" as const, enabled: false }]
    expect(syslogNoteFor({ channelIds: ["s"] }, channels)).toMatch(/sends only to channels on this computer/)
    expect(syslogNoteFor({ channelIds: ["s", "w"] }, channels)).toBe("This alert also sends to a syslog channel that only works while this computer is on.")
    expect(syslogNoteFor({ channelIds: ["w", "off"] }, channels)).toBeNull()
  })
})
