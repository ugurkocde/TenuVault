import { lookup } from "node:dns/promises"
import { request } from "node:https"
import { BlockList, isIP } from "node:net"

const special = new BlockList()
for (const range of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]) {
  const [address, bits] = range.split("/")
  special.addSubnet(address!, Number(bits), address!.includes(":") ? "ipv6" : "ipv4")
}
const globalV6 = new BlockList()
globalV6.addSubnet("2000::", 3, "ipv6")

export function publicAddress(address: string) {
  if (isIP(address) === 4) return !special.check(address)
  return isIP(address) === 6 && globalV6.check(address, "ipv6") && !special.check(address, "ipv6")
}

// Preserve the original Host and TLS identity. Never follow a redirect, reuse a
// connection from another lookup, or delegate name resolution to a proxy.
export async function postServiceWebhook(url: string, payload: { headers: Record<string, string>; body: string }, signal: AbortSignal) {
  const target = new URL(url)
  const host = target.hostname.replace(/^\[|\]$/g, "")
  const addresses = await lookup(host, { all: true })
  if (!addresses.length || !addresses.every(row => publicAddress(row.address))) throw new Error("ENOTPUBLIC")
  const { address, family } = addresses[0]!
  signal.throwIfAborted()
  return new Promise<number>((resolve, reject) => {
    const req = request(target, { method: "POST", signal, agent: false, family,
      lookup: (_name, _options, callback) => callback(null, address, family), headers: payload.headers }, response => {
      response.destroy()
      resolve(response.statusCode ?? 503)
    })
    req.on("error", reject)
    req.end(payload.body)
  })
}
