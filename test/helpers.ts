export function memoryStore() {
  const values = new Map<string, string>()
  return {
    get: (key: string) => values.get(key) ?? null,
    set: (key: string, value: string) => void values.set(key, value),
    setMany: (changes: Record<string, string>) => { for (const [key, value] of Object.entries(changes)) values.set(key, value) },
    delete: (key: string) => void values.delete(key),
    keys: () => [...values.keys()],
    values,
  }
}

/**
 * A body of `chunks` MiB with no content length, counting the chunks a reader pulled, so a test can
 * prove a reader stopped at its cap instead of buffering the whole body. `first` is sent before the
 * filler, for example a JSON prefix or a sealed envelope header.
 */
export function endlessBody(chunks = 40, first: Uint8Array = new Uint8Array(0)): { body: ReadableStream<Uint8Array>; pulled: () => number } {
  const chunk = new Uint8Array(1024 * 1024).fill(0x20)
  let pulled = 0
  let started = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!started && first.byteLength) { started = true; controller.enqueue(first); return }
      if (pulled >= chunks) return controller.close()
      pulled++
      controller.enqueue(chunk)
    },
  })
  return { body, pulled: () => pulled }
}

/** Answer an otherwise empty Intune tenant, including its tenant-wide compliance settings. */
/**
 * How a tenant that set none of them up answers the tenant-wide Intune objects other than the compliance
 * settings: no push certificate was ever uploaded (404), and Managed Google Play is not bound.
 */
export const EMPTY_TENANT_SINGLETONS: Record<string, () => Response> = {
  "/beta/deviceManagement/remoteAssistanceSettings": () => Response.json({ remoteAssistanceState: "disabled", allowSessionsToUnenrolledDevices: false, blockChat: false }),
  "/beta/deviceManagement/dataProcessorServiceForWindowsFeaturesOnboarding": () => Response.json({ hasValidWindowsLicense: false, areDataProcessorServiceForWindowsFeaturesEnabled: false }),
  "/beta/deviceManagement/applePushNotificationCertificate": () => Response.json({ error: { code: "ResourceNotFound", message: "Not found" } }, { status: 404 }),
  "/beta/deviceManagement/androidManagedStoreAccountEnterpriseSettings": () => Response.json({ id: "androidManagedStoreAccountEnterpriseSettings", bindStatus: "notBound" }),
}

export function emptyIntuneRead(pathname: string): Response {
  const singleton = EMPTY_TENANT_SINGLETONS[pathname]
  if (singleton) return singleton()
  return Response.json(pathname === "/beta/deviceManagement/settings" ? {
    deviceComplianceCheckinThresholdDays: 0,
    isScheduledActionEnabled: true,
    secureByDefault: false,
    enhancedJailBreak: false,
  } : { value: [] })
}

/** Add the response time of the synthetic Microsoft endpoint. */
export function withServerDate(response: Response, time: Date): Response {
  response.headers.set("date", time.toUTCString())
  return response
}
