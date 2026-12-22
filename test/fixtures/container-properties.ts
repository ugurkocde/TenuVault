/** Azure's answer to Get Container Properties, with the headers a storage account returned on 2026-12-22. */
export function containerProperties(url: URL, method = "GET", rules: { legalHold?: boolean; timePolicy?: boolean; versionLevel?: boolean } = {}): Response | undefined {
  if (method !== "GET" || url.searchParams.get("restype") !== "container" || url.searchParams.has("comp")) return undefined
  return new Response(null, { status: 200, headers: {
    "x-ms-has-legal-hold": String(rules.legalHold ?? false),
    "x-ms-has-immutability-policy": String(rules.timePolicy ?? false),
    "x-ms-immutable-storage-with-versioning-enabled": String(rules.versionLevel ?? false),
  } })
}
