import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Tenant } from "../../src/portal/contexts/TenantContext"
import type { DeliveryDetail, NotificationsStatus, PublicChannel } from "../../src/renderer/features/notifications/api"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const state = vi.hoisted(() => ({ status: null as unknown as NotificationsStatus, added: [] as unknown[], updated: [] as Array<{ channelId: string; body: unknown }>, delivery: null as unknown as DeliveryDetail }))

vi.mock("../../src/renderer/features/notifications/api", async (original) => ({
  ...(await original<typeof import("../../src/renderer/features/notifications/api")>()),
  notificationsApi: {
    status: async () => state.status,
    addChannel: async (_tenant: unknown, body: unknown) => { state.added.push(body); return { channel: null } },
    updateChannel: async (_tenant: unknown, channelId: string, body: unknown) => { state.updated.push({ channelId, body }); return { channel: null } },
    getDelivery: async () => state.delivery,
    getCardLayout: async () => ({ layout: { base: {} } }),
    listAuditCategories: async () => ({ categories: [], source: "known" }),
  },
}))
vi.mock("../../src/portal/contexts/TenantContext", () => ({ useTenants: () => [] }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: () => undefined }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { auth: { packConsentPlan: async () => ({ packs: [] }) }, license: { open: vi.fn() }, app: { openExternal: async () => undefined } } }))
vi.mock("../../src/renderer/features/notifications/optional-permissions", async (original) => ({
  ...(await original<typeof import("../../src/renderer/features/notifications/optional-permissions")>()),
  useOptionalPermission: () => null,
}))

import { ChannelsTab, DeliveriesTab } from "../../src/renderer/features/notifications/NotificationsPanel"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  state.added = []
  state.updated = []
})

const tenant = { id: 1, name: "Contoso", credentials: { tenantId: "tenant" } } as unknown as Tenant
const empty: NotificationsStatus = { channels: [], rules: [], auditWatch: null, deliveries: [], licensed: true, runtimeNote: "Runs while TenuVault runs." }
const legacyWebhook: PublicChannel = { id: "w1", kind: "webhook", title: "Ticketing", enabled: true, urlHost: "hooks.fabrikam.example", headerName: "X-Key", hasSecret: true, signRequests: false, recipients: [], lastDelivery: null }

async function render(component: typeof ChannelsTab, url = "/portal/alerts/channels"): Promise<HTMLElement> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(createElement(MemoryRouter, { initialEntries: [url] }, createElement(QueryClientProvider, { client }, createElement(component, { tenant, plan: "pro", allowed: true })))))
  for (let attempt = 0; attempt < 20 && !container.textContent?.includes("Channels"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container
}

const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement
const button = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text) as HTMLButtonElement
function setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }))
  })
}
const preset = (id: string) => dialog().querySelector(`[data-webhook-preset="${id}"] input`) as HTMLInputElement
const labelled = (text: string) => [...dialog().querySelectorAll("label")].find((entry) => entry.textContent?.startsWith(text))?.querySelector("input, select") as HTMLInputElement
const formatSelect = () => dialog().querySelector('select[name="format"]') as HTMLSelectElement
async function submit() {
  await act(async () => { button(dialog(), "Add channel").click() })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function openAddWebhook() {
  state.status = empty
  const container = await render(ChannelsTab)
  act(() => button(container, "Add channel").click())
  setValue(dialog().querySelector("select") as HTMLSelectElement, "webhook")
}

describe("the webhook channel dialog", () => {
  it("offers the presets as a radio group, generic Standard JSON first", async () => {
    await openAddWebhook()
    const group = dialog().querySelector("fieldset")!
    expect(group.querySelector("legend")?.textContent).toBe("Send to")
    expect([...group.querySelectorAll('input[type="radio"]')].map((input) => (input as HTMLInputElement).value)).toEqual(["generic", "splunk-raw", "datadog", "sumo", "elastic-agent"])
    expect(preset("generic").checked).toBe(true)
    expect([...formatSelect().options].map((option) => option.textContent)).toEqual(["Standard JSON", "Flat JSON", "CEF"])
    expect(formatSelect().value).toBe("envelope-v1")
    // Each radio and the format select carry their one line description.
    expect(document.getElementById(preset("splunk-raw").getAttribute("aria-describedby")!)?.textContent).toContain("HEC token")
    expect(document.getElementById(formatSelect().getAttribute("aria-describedby")!)?.textContent).toContain("tenuvault.notification/v1")
  })

  it("Splunk fixes the Authorization header, needs the token and sends the preset with flat JSON", async () => {
    await openAddWebhook()
    act(() => preset("splunk-raw").click())
    const header = labelled("Secret header")
    expect(header.value).toBe("Authorization")
    expect(header.readOnly).toBe(true)
    expect(dialog().textContent).toContain("/services/collector/raw")
    expect(formatSelect().value).toBe("flat-json")
    setValue(labelled("https URL"), "https://splunk.contoso.example:8088/services/collector/raw")
    expect(button(dialog(), "Add channel").disabled).toBe(true)
    expect(dialog().textContent).toContain("Splunk HEC (raw) needs this value: HEC token.")
    setValue(labelled("HEC token"), "hec-token")
    expect(button(dialog(), "Add channel").disabled).toBe(false)
    await submit()
    expect(state.added).toEqual([{ kind: "webhook", url: "https://splunk.contoso.example:8088/services/collector/raw", preset: "splunk-raw", format: "flat-json", headerName: "Authorization", headerValue: "hec-token", signRequests: false, includeActor: false }])
  })

  it("keeps a picked format and signing when switching presets away and back", async () => {
    await openAddWebhook()
    setValue(formatSelect(), "cef")
    const sign = () => [...dialog().querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.startsWith("Sign requests")) as HTMLInputElement
    act(() => sign().click())
    act(() => preset("sumo").click())
    act(() => preset("generic").click())
    expect(formatSelect().value).toBe("cef")
    expect(sign().checked).toBe(true)
  })

  it("Datadog takes only flat JSON", async () => {
    await openAddWebhook()
    act(() => preset("datadog").click())
    expect([...formatSelect().options].map((option) => option.value)).toEqual(["flat-json"])
    expect(labelled("Secret header").value).toBe("DD-API-KEY")
  })

  it("Sumo Logic hides the secret fields and sends no secret", async () => {
    await openAddWebhook()
    act(() => preset("sumo").click())
    expect(labelled("Secret header")).toBeUndefined()
    expect(dialog().textContent).toContain("needs no secret")
    setValue(formatSelect(), "cef")
    // The address is the credential here, so it is hidden like a secret.
    expect(labelled("https URL").type).toBe("password")
    setValue(labelled("https URL"), "https://endpoint1.collection.sumologic.com/receiver/v1/http/abc")
    await submit()
    expect(state.added).toEqual([{ kind: "webhook", url: "https://endpoint1.collection.sumologic.com/receiver/v1/http/abc", preset: "sumo", format: "cef", includeActor: false }])
  })

  it("editing a channel saved before presets sends only what changed", async () => {
    state.status = { ...empty, channels: [legacyWebhook] }
    const container = await render(ChannelsTab)
    act(() => button(container, "Edit").click())
    expect(preset("generic").checked).toBe(true)
    expect(formatSelect().value).toBe("envelope-v1")
    expect(labelled("Secret header name").value).toBe("X-Key")
    setValue(formatSelect(), "cef")
    await act(async () => { button(dialog(), "Save channel").click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(state.updated).toEqual([{ channelId: "w1", body: { format: "cef" } }])
  })

  it("asks for a new secret when the destination changes, and offers signing only for a generic webhook", async () => {
    state.status = { ...empty, channels: [legacyWebhook] }
    const container = await render(ChannelsTab)
    act(() => button(container, "Edit").click())
    const sign = () => [...dialog().querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.startsWith("Sign requests"))
    expect(sign()).toBeDefined()
    act(() => preset("datadog").click())
    expect(sign()).toBeUndefined()
    expect(button(dialog(), "Save channel").disabled).toBe(true)
    expect(dialog().textContent).toContain("Saving removes the secret stored for the previous destination.")
    setValue(labelled("API key"), "dd-key")
    // The stored address belongs to the previous destination.
    expect(button(dialog(), "Save channel").disabled).toBe(true)
    setValue(labelled("https URL"), "https://http-intake.logs.datadoghq.com/api/v2/logs")
    expect(button(dialog(), "Save channel").disabled).toBe(false)
    // A key typed for one platform is not kept for the next one.
    act(() => preset("splunk-raw").click())
    expect(labelled("HEC token").value).toBe("")
    setValue(labelled("HEC token"), "hec")
    // Nor is its address.
    expect(labelled("https URL").value).toBe("")
    expect(button(dialog(), "Save channel").disabled).toBe(true)
    setValue(labelled("https URL"), "https://splunk.example:8088/services/collector/raw")
    // The original format is sent too, because the preset has another default.
    setValue(formatSelect(), "envelope-v1")
    await act(async () => { button(dialog(), "Save channel").click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(state.updated).toEqual([{ channelId: "w1", body: { url: "https://splunk.example:8088/services/collector/raw", preset: "splunk-raw", format: "envelope-v1", headerValue: "hec" } }])
  })

  it("keeps no address or secret when the kind of channel changes", async () => {
    await openAddWebhook()
    act(() => preset("datadog").click())
    setValue(labelled("https URL"), "https://http-intake.logs.datadoghq.com/api/v2/logs")
    setValue(labelled("API key"), "dd-key")
    const kind = (value: string) => setValue(dialog().querySelector("select") as HTMLSelectElement, value)
    kind("teams")
    expect((dialog().querySelector('input[type="url"]') as HTMLInputElement).value).toBe("")
    // Signing belongs to the webhook and does not hold back another kind.
    kind("webhook")
    act(() => preset("generic").click())
    act(() => ([...dialog().querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.startsWith("Sign requests")) as HTMLInputElement).click())
    kind("teams")
    setValue(dialog().querySelector('input[type="url"]') as HTMLInputElement, "https://teams.example/workflow")
    expect(button(dialog(), "Add channel").disabled).toBe(false)
    kind("webhook")
    act(() => preset("datadog").click())
    expect(labelled("API key").value).toBe("")
    expect(button(dialog(), "Add channel").disabled).toBe(true)
  })

  it("offers no removal of the secret for a platform that needs one", async () => {
    for (const [preset, offered] of [["datadog", false], ["elastic-agent", true]] as const) {
      state.status = { ...empty, channels: [{ ...legacyWebhook, preset, format: "flat-json", signRequests: false }] }
      const container = await render(ChannelsTab)
      act(() => button(container, "Edit").click())
      expect(dialog().textContent!.includes("Remove the stored secret"), preset).toBe(offered)
      for (const root of roots.splice(0)) act(() => root.unmount())
    }
  })

  it("never saves a stored signing key as a header value", async () => {
    state.status = { ...empty, channels: [{ ...legacyWebhook, signRequests: true }] }
    const container = await render(ChannelsTab)
    act(() => button(container, "Edit").click())
    const box = (text: string) => [...dialog().querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.startsWith(text)) as HTMLInputElement
    act(() => box("Remove the stored secret").click())
    act(() => preset("datadog").click())
    act(() => preset("generic").click())
    // Coming back restores the stored secret together with its use.
    expect(box("Sign requests").checked).toBe(true)
    act(() => box("Sign requests").click())
    expect(button(dialog(), "Save channel").disabled).toBe(true)
    expect(dialog().textContent).toContain("The stored secret is a signing key")
    setValue(labelled("Secret value"), "header-secret")
    expect(button(dialog(), "Save channel").disabled).toBe(false)
  })

  it("drops a typed signing key when the removal of the stored secret is taken back", async () => {
    state.status = { ...empty, channels: [{ ...legacyWebhook, headerName: "X-Key", signRequests: false }] }
    const container = await render(ChannelsTab)
    act(() => button(container, "Edit").click())
    const box = (text: string) => [...dialog().querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.startsWith(text)) as HTMLInputElement
    act(() => box("Sign requests").click())
    // A key typed for signing is never left as a header secret, whichever way signing goes off.
    setValue(labelled("Secret value"), "signing-key")
    act(() => box("Sign requests").click())
    expect(labelled("Secret value").value).toBe("")
    act(() => box("Sign requests").click())
    setValue(labelled("Secret value"), "signing-key")
    act(() => box("Remove the stored secret").click())
    act(() => box("Remove the stored secret").click())
    // The channel sends its secret in a header again, so the key typed for signing must not be left.
    expect(box("Sign requests").checked).toBe(false)
    expect(labelled("Secret value").value).toBe("")
  })

  it("keeps the own header name of an Elastic channel when coming back to it", async () => {
    state.status = { ...empty, channels: [{ ...legacyWebhook, preset: "elastic-agent", format: "flat-json", headerName: "X-Own" }] }
    const container = await render(ChannelsTab)
    act(() => button(container, "Edit").click())
    act(() => preset("sumo").click())
    act(() => preset("elastic-agent").click())
    expect(labelled("Secret header name").value).toBe("X-Own")
  })

  it("asks for the secret again when only the address changes", async () => {
    state.status = { ...empty, channels: [legacyWebhook] }
    const container = await render(ChannelsTab)
    act(() => button(container, "Edit").click())
    // Removing the stored secret is a choice for this platform only.
    const remove = () => [...dialog().querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.startsWith("Remove the stored secret")) as HTMLInputElement
    act(() => remove().click())
    act(() => preset("elastic-agent").click())
    expect(labelled("Secret value").disabled).toBe(false)
    act(() => preset("generic").click())
    expect(remove().checked).toBe(false)
    setValue(labelled("https URL"), "https://other.example/hook")
    expect(dialog().textContent).toContain("A new address needs the secret again.")
    expect(button(dialog(), "Save channel").disabled).toBe(true)
    setValue(labelled("Secret value"), "fresh")
    expect(button(dialog(), "Save channel").disabled).toBe(false)
  })

  it("the delivery view shows the webhook request as sent", async () => {
    state.status = { ...empty, deliveries: [{ id: "d1", eventType: "backup.failed", title: "Backup failed: Contoso", channelTitle: "Splunk", state: "sent", attempts: 1, lastError: null, at: "2026-11-30T10:00:00Z" }] } as NotificationsStatus
    state.delivery = {
      id: "d1", state: "sent", attempts: 1, lastError: null, sentAt: "2026-11-30T10:00:00Z", channelTitle: "Splunk", channelKind: "webhook",
      envelope: { schema: "tenuvault.notification/v1", eventId: "e1", type: "backup.failed", severity: "critical", tenant: { id: "t", name: "Contoso" }, occurredAt: "2026-11-30T10:00:00Z", title: "Backup failed: Contoso", summary: "s", details: [], items: [], moreCount: 0, source: "desktop" },
      request: { method: "POST", url: "https://splunk.contoso.example/[hidden]", format: "cef", preset: "splunk-raw", contentType: "text/plain; charset=utf-8", headers: [{ name: "Authorization", value: "Splunk [hidden]" }], body: "CEF:0|UgurLabs|TenuVault|0.6.0|backup.failed|Backup failed: Contoso|9|msg=s" },
    }
    const container = await render(DeliveriesTab, "/portal/alerts/deliveries")
    for (let attempt = 0; attempt < 20 && !container.textContent?.includes("Backup failed"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    act(() => button(container, "View").click())
    for (let attempt = 0; attempt < 20 && !dialog()?.textContent?.includes("CEF:0"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(button(dialog(), "Webhook request").getAttribute("aria-pressed")).toBe("true")
    expect(dialog().querySelector('[aria-label="Request body as sent"]')?.textContent).toBe("CEF:0|UgurLabs|TenuVault|0.6.0|backup.failed|Backup failed: Contoso|9|msg=s")
    expect(dialog().textContent).toContain("Splunk [hidden]")
  })
})
