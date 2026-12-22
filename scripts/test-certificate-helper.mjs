// Signs with real certificates of the Windows certificate store, through the code the app uses:
// a key that cannot be exported, and one of an older key provider.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { buildCertificateHelper } from './build-certificate-helper.mjs'

if (process.platform === 'win32') {
  const root = resolve(import.meta.dirname, '..'), folder = mkdtempSync(join(tmpdir(), 'tenuvault-certificates-'))
  // Started from PowerShell 7, Windows PowerShell would load that version's modules and have no Cert: drive.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  const powershell = (script) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Import-Module Microsoft.PowerShell.Security; ${script}`], { encoding: 'utf8', env }).trim()
  const created = []
  try {
    const helperPath = join(folder, 'TenuVault.Certificates.exe'), bundle = join(folder, 'certificates.cjs')
    buildCertificateHelper(helperPath, { release: false })
    await build({
      stdin: { contents: 'export * from "./src/main/auth/windows-certificates"; export * from "./src/main/auth/client-assertion"', resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'error',
    })
    const { certificateHelper, listWindowsCertificates, signWithWindowsCertificate, certificateAssertion } = createRequire(import.meta.url)(bundle)
    const helper = certificateHelper(helperPath)
    const create = (options) => {
      const thumbprint = powershell(`(New-SelfSignedCertificate -Subject 'CN=TenuVault helper test' -CertStoreLocation Cert:\\CurrentUser\\My -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddDays(1) ${options}).Thumbprint`)
      created.push(thumbprint)
      return thumbprint
    }
    const modern = create("-KeyAlgorithm RSA -KeyLength 2048 -Provider 'Microsoft Software Key Storage Provider'")
    const legacy = create("-KeyLength 2048 -KeySpec Signature -Provider 'Microsoft Enhanced RSA and AES Cryptographic Provider'")
    const small = create("-KeyAlgorithm RSA -KeyLength 1024 -Provider 'Microsoft Software Key Storage Provider'")
    const elliptic = create("-KeyAlgorithm ECDSA_nistP256 -Provider 'Microsoft Software Key Storage Provider'")

    const listed = await listWindowsCertificates(helper)
    const find = (thumbprint) => listed.find((certificate) => certificate.thumbprint === thumbprint)
    assert.equal(find(modern)?.store, 'CurrentUser')
    assert.equal(find(modern).subject, 'TenuVault helper test')
    assert.equal(find(modern).hardware, false)
    assert.ok(find(legacy), 'a certificate of an older key provider is listed')
    assert.equal(find(small), undefined, 'a key Entra ID refuses is not offered')
    assert.equal(find(elliptic), undefined, 'a key that is not RSA is not offered')

    const assertion = (thumbprint, padding) => certificateAssertion({ padding,
      tenantId: '11111111-1111-1111-1111-111111111111', clientId: '22222222-2222-2222-2222-222222222222', certificatePem: find(thumbprint).certificatePem,
      sign: (data, padding) => signWithWindowsCertificate(helper, find(thumbprint), data, padding),
    })
    // certificateAssertion only returns an assertion whose signature it verified with the certificate.
    assert.equal((await assertion(modern)).padding, 'pss')
    assert.equal((await assertion(modern, 'pkcs1')).padding, 'pkcs1')
    // Whether an older provider can sign PS256 depends on the Windows version. Either way the assertion is valid.
    console.log(`Older key provider signs with ${(await assertion(legacy)).padding}`)

    await assert.rejects(signWithWindowsCertificate(helper, { store: 'CurrentUser', thumbprint: '0'.repeat(40) }, Buffer.from('x'), 'pss'), /no longer in the Windows certificate store/)
    await assert.rejects(helper({ action: 'export', store: 'CurrentUser', thumbprint: modern }), /Unknown certificate request/)
    console.log('Windows certificate helper: ok')
  } finally {
    for (const thumbprint of created) try { powershell(`Remove-Item -LiteralPath 'Cert:\\CurrentUser\\My\\${thumbprint}' -DeleteKey`) } catch { /* The runner is discarded. */ }
    rmSync(folder, { recursive: true, force: true })
  }
}
