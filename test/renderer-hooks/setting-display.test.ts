import { act, createElement, Fragment } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { SettingName, SettingValue } from "../../src/portal/components/settings/setting-display"

it("shows the catalog name, category and tooltip, with technical details collapsed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const id = "device_vendor_msft_policy_config_defender_cloudblocklevel"
  const option = `${id}_4`
  const names = {
    settings: { [id]: "Cloud Block Level" },
    categories: { [id]: "Defender › Scan" },
    descriptions: { [id]: "Set the cloud protection level." },
    options: { [option]: "High Plus" },
  }
  try {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(SettingName, { settingKey: `${id}#1`, names, technical: JSON.stringify({ value: option }) }),
      createElement(SettingValue, { settingKey: id, names, serialized: true, value: JSON.stringify({ choiceSettingValue: { value: option } }) }),
      createElement(SettingValue, { value: [true, false, 4, "literal", "extra"] }),
      createElement(SettingName, { settingKey: "device_vendor_msft_policy_config_defender_allowarchivescanning" }),
    )))
    expect(container.textContent).toContain("Cloud Block Level")
    expect(container.textContent).toContain("Defender › Scan")
    expect(container.textContent).toContain("Defender: Allow archive scanning")
    expect(container.textContent).toContain("High Plus")
    expect(container.textContent).toContain("Enabled, Disabled, 4, literal, +1 more")
    const info = container.querySelector('button[aria-label="About this setting"]')!
    const tooltip = document.getElementById(info.getAttribute("aria-describedby")!)!
    expect(tooltip.getAttribute("role")).toBe("tooltip")
    expect(tooltip.textContent).toBe(names.descriptions[id])
    const disclosure = container.querySelector("details")!
    expect(disclosure.open).toBe(false)
    expect(disclosure.querySelector("summary")?.textContent).toBe("Show technical details")
    expect(disclosure.textContent).toContain(id)
    expect(disclosure.textContent).toContain(JSON.stringify({ value: option }))
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
