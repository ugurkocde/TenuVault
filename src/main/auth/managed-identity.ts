import { request as httpRequest } from "node:http"
import { LogLevel, ManagedIdentityApplication, type INetworkModule, type NetworkRequestOptions, type NetworkResponse } from "@azure/msal-node"

/** The endpoints a computer's own identity is served from. They exist only on the computer itself. */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "169.254.169.254"])
const TIMEOUT_MS = 10_000
const MAX_BYTES = 256 * 1024

/**
 * Talks to the identity endpoint of this computer directly. These requests must never go through a
 * proxy: it would answer for another computer, or see the identity's token.
 */
export const localIdentityNetwork: INetworkModule = {
  sendGetRequestAsync: (url, options) => send(url, "GET", options),
  sendPostRequestAsync: (url, options) => send(url, "POST", options),
}

function send<T>(url: string, method: "GET" | "POST", options?: NetworkRequestOptions): Promise<NetworkResponse<T>> {
  const target = new URL(url)
  if (target.protocol !== "http:" || !LOCAL_HOSTS.has(target.hostname)) return Promise.reject(new Error("This managed identity endpoint is not supported."))
  return new Promise((resolve, reject) => {
    const request = httpRequest(target, { method, headers: options?.headers, timeout: TIMEOUT_MS }, (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BYTES) request.destroy(new Error("The identity endpoint returned too much data."))
        else chunks.push(chunk)
      })
      response.on("error", reject)
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let body: unknown = {}
        // Azure Arc answers its first request with a challenge that has no JSON body.
        try { body = text ? JSON.parse(text) : {} } catch { body = {} }
        const headers = Object.fromEntries(Object.entries(response.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, Array.isArray(value) ? value.join(", ") : value]]))
        resolve({ headers, body: body as T, status: response.statusCode ?? 0 })
      })
    })
    request.on("timeout", () => request.destroy(new Error("The identity endpoint did not answer.")))
    request.on("error", reject)
    if (options?.body) request.write(options.body)
    request.end()
  })
}

export class ManagedIdentityUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ManagedIdentityUnavailable"
  }
}

export type AcquireManagedIdentity = (resource: string, options: { clientId?: string; fresh?: boolean }) => Promise<{ accessToken: string; expiresOn?: Date | null }>

/** Tokens of this computer's managed identity: an Azure VM's, or an Azure Arc server's. */
export function managedIdentityTokens(networkClient: INetworkModule = localIdentityNetwork): AcquireManagedIdentity {
  const apps = new Map<string, ManagedIdentityApplication>()
  return async (resource, { clientId, fresh }) => {
    const key = clientId ?? ""
    let app = apps.get(key)
    if (!app) {
      app = new ManagedIdentityApplication({
        ...(clientId ? { managedIdentityIdParams: { userAssignedClientId: clientId } } : {}),
        system: {
          networkClient,
          // The caller retries. MSAL's own retries would keep a computer without an identity waiting for minutes.
          disableInternalRetries: true,
          loggerOptions: { logLevel: LogLevel.Error, piiLoggingEnabled: false, loggerCallback: () => undefined },
        },
      })
      apps.set(key, app)
    }
    try {
      const result = await app.acquireToken({ resource, forceRefresh: fresh === true })
      if (!result.accessToken) throw new Error("No token was returned.")
      return { accessToken: result.accessToken, expiresOn: result.expiresOn }
    } catch (error) {
      throw explained(error, clientId)
    }
  }
}

function explained(error: unknown, clientId?: string): Error {
  const code = error && typeof error === "object" && "errorCode" in error ? String(error.errorCode) : ""
  const message = error instanceof Error ? error.message : String(error)
  if (/EACCES|EPERM|unable_to_read_secret_file/i.test(`${code} ${message}`)) {
    return new ManagedIdentityUnavailable("Windows did not let TenuVault read the Azure Arc identity. Add this account to the local group \"Hybrid agent extension applications\", sign out of Windows and try again.", { cause: error })
  }
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ETIMEDOUT|did not answer|network_error|socket hang up/i.test(`${code} ${message}`)) {
    return new ManagedIdentityUnavailable("This computer has no managed identity that answers. It works on Azure virtual machines and Azure Arc servers with an identity turned on.", { cause: error })
  }
  if (/identity not found|invalid_request|user_assigned/i.test(`${code} ${message}`)) {
    return new ManagedIdentityUnavailable(clientId
      ? "Azure has no user-assigned identity with this client ID on this computer. Check the ID, or assign the identity to the virtual machine."
      : "Azure has no system-assigned identity on this computer. Turn it on, or enter the client ID of a user-assigned one.", { cause: error })
  }
  return new ManagedIdentityUnavailable("Azure did not issue a token for this computer's managed identity. Try again in a few minutes.", { cause: error })
}
