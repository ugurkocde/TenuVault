import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface SyslogIdentity {
  cert: string
  key: string
}

export const hasOpenssl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0

/**
 * A test CA, a collector certificate it signed and a self-signed one, made with openssl for one
 * test run. No key is kept in the repository.
 */
export function makeSyslogCertificates(): { ca: string; server: SyslogIdentity; untrusted: SyslogIdentity } {
  const dir = mkdtempSync(join(tmpdir(), "tv-syslog-"))
  const file = (name: string) => join(dir, name)
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" })
  const names = "DNS:collector.test,DNS:localhost,IP:127.0.0.1,IP:::1"
  const config = (name: string, commonName: string, extensions: string[]) =>
    writeFileSync(file(name), ["[req]", "distinguished_name=dn", "prompt=no", "x509_extensions=ext", "[dn]", `CN=${commonName}`, "[ext]", ...extensions].join("\n"))
  try {
    config("ca.cnf", "TenuVault Test Syslog CA", ["basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign,cRLSign", "subjectKeyIdentifier=hash"])
    config("server.cnf", "collector.test", ["basicConstraints=critical,CA:FALSE", "extendedKeyUsage=serverAuth", `subjectAltName=${names}`])
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2", "-config", file("ca.cnf"), "-keyout", file("ca.key"), "-out", file("ca.pem"))
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256", "-config", file("server.cnf"), "-keyout", file("server.key"), "-out", file("server.csr"))
    openssl("x509", "-req", "-sha256", "-days", "2", "-in", file("server.csr"), "-CA", file("ca.pem"), "-CAkey", file("ca.key"), "-set_serial", "0x2a", "-extfile", file("server.cnf"), "-extensions", "ext", "-out", file("server.pem"))
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2", "-config", file("server.cnf"), "-keyout", file("untrusted.key"), "-out", file("untrusted.pem"))
    const read = (name: string) => readFileSync(file(name), "utf8")
    return { ca: read("ca.pem"), server: { cert: read("server.pem"), key: read("server.key") }, untrusted: { cert: read("untrusted.pem"), key: read("untrusted.key") } }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
