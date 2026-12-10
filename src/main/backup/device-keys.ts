import { LARGE_MAX_ITEMS } from "../../shared/large-backup"
import type { Item } from "../../shared/intune/registry"

export const MANAGED_DEVICES_PATH = "https://graph.microsoft.com/v1.0/deviceManagement/managedDevices?$select=id,azureADDeviceId,serialNumber,manufacturer,model&$top=999"

export type IntuneDeviceKeys = { serialNumber: string, manufacturer: string | null, model: string | null }

const text = (value: unknown) => typeof value === "string" ? value.trim() : ""

const PLACEHOLDER_SERIALS: ReadonlySet<string> = new Set([
  "defaultstring", "default string", "to be filled by o.e.m.", "system serial number", "chassis serial number", "none", "n/a",
  "not applicable", "not specified", "invalid", "0123456789", "123456789",
])

/** False for blank values, firmware placeholders such as "Defaultstring", and values made of one repeated character. */
export function isUsableSerial(value: unknown): boolean {
  if (typeof value !== "string") return false
  const serial = value.trim().replace(/\s+/g, " ").toLowerCase()
  return !!serial && !/^(.)\1*$/u.test(serial) && !PLACEHOLDER_SERIALS.has(serial)
}
const hardware = (device: Item) => `${text(device.serialNumber)}\n${text(device.manufacturer)}\n${text(device.model)}`.toLowerCase()

/**
 * Hardware keys by lowercase Entra device ID, from one read of the managed devices. A device is left
 * out when its serial number is unusable (blank or a firmware placeholder) or when its serial, manufacturer and model (or its Entra
 * ID) appear on more than one managed device, because such a key would not identify one machine.
 */
export async function collectIntuneDeviceKeys(pages: AsyncIterable<Item[]>): Promise<Map<string, IntuneDeviceKeys>> {
  const keys = new Map<string, IntuneDeviceKeys>()
  const hardwareCount = new Map<string, number>()
  const ambiguousIds = new Set<string>()
  let seen = 0
  for await (const page of pages) {
    for (const device of page) {
      if (++seen > LARGE_MAX_ITEMS) throw new Error("Too many managed devices to read")
      const serial = text(device.serialNumber)
      if (!isUsableSerial(serial)) continue
      hardwareCount.set(hardware(device), (hardwareCount.get(hardware(device)) ?? 0) + 1)
      const id = text(device.azureADDeviceId).toLowerCase()
      if (!id) continue
      if (keys.has(id)) ambiguousIds.add(id)
      keys.set(id, { serialNumber: serial, manufacturer: text(device.manufacturer) || null, model: text(device.model) || null })
    }
  }
  for (const [id, key] of keys) {
    if (ambiguousIds.has(id) || hardwareCount.get(hardware(key)) !== 1) keys.delete(id)
  }
  return keys
}

/** Adds `intuneKeys` to a device snapshot that has a unique managed device. Other snapshots are unchanged. */
export function attachIntuneKeys(snapshot: Item, keys: ReadonlyMap<string, IntuneDeviceKeys>): Item {
  const key = typeof snapshot.deviceId === "string" ? keys.get(snapshot.deviceId.toLowerCase()) : undefined
  return key ? { ...snapshot, intuneKeys: key } : snapshot
}
