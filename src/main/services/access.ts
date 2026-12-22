import { MODULES, type ServiceSelection } from "../../shared/services/modules"

/**
 * No service that can prove management access is on for the tenant. The message names a setting to
 * change and nothing about the account, so it is shown as it is; signing in again would not help.
 */
export class ServiceOffError extends Error {}

/**
 * Proves before the restore history opens that an account can read a service the tenant backs up, with that service's one small
 * read. The check follows the tenant's services, so a tenant without Intune is not asked for Intune
 * access: the first service that is on and has such a read decides. A tenant with no such service
 * is refused, because nothing could show that the account manages it.
 *
 * `read` makes the request for a Microsoft Graph beta path with the account's token.
 */
export async function requireServiceAccess(selection: ServiceSelection, read: (path: string) => Promise<Response>): Promise<void> {
  const module = MODULES.find((candidate) => candidate.accessProbe && selection.services.includes(candidate.id))
  if (!module?.accessProbe) throw new ServiceOffError(`Turn on ${MODULES.filter((candidate) => candidate.accessProbe).map((candidate) => candidate.label).join(" or ")} for this tenant in Settings before opening this tenant's restore history.`)
  const response = await read(module.accessProbe)
  if (!response.ok || !Array.isArray((await response.json()).value)) throw new Error(`${module.label} management access is required for this tenant's restore history.`)
}
