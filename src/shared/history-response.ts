// Only the desktop broker can attest to the origin of a response. Neither
// storage headers nor JSON fields are evidence of a service projection.
const shared = new WeakSet<Response>()
export function serviceResponse(response: Response) {
  shared.add(response)
  return response
}
export const fromService = (response: Response) => shared.has(response)
export function readManifest(response: Response, value: unknown) {
  if (value && typeof value === "object" && !fromService(response)) Reflect.deleteProperty(value, "RedactedFolders")
  return value
}
