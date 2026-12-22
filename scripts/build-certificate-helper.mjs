import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const compiler = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')

/** Builds the helper that signs with certificates of the Windows certificate store. Windows only. */
export function buildCertificateHelper(output = join(root, 'out', 'helper', 'TenuVault.Certificates.exe')) {
  if (process.platform !== 'win32') return
  mkdirSync(resolve(output, '..'), { recursive: true })
  execFileSync(compiler(), ['/nologo', '/target:exe', '/platform:anycpu', '/optimize+', '/r:System.Web.Extensions.dll', `/out:${output}`, join(root, 'native', 'certificates', 'Program.cs')], { stdio: 'inherit' })
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) buildCertificateHelper()
