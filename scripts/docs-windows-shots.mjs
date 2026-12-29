import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Use the Windows capture command in docs-site/SCREENSHOTS.md after building the app.
// The three Settings crops use CDP directly. Only the full wizard frame increments the runner's count.
export async function captureWindows({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  const tenant = await main.evaluate(`(() => {
    const req = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-windows-shots.cjs')
    const { app, ipcMain } = req('electron')
    if (process.platform !== 'win32' || !req('node:path').basename(app.getPath('userData')).startsWith('tenuvault-marketing-')) throw Error('Use the disposable Windows capture runner')
    const m = globalThis.__marketingMock
    const { tenantId } = m.accounts[0]
    const version = app.getVersion()
    const backup = m.backups[tenantId].find(b => b.type === 'scheduled' && b.status === 'Completed')
    const schedule = { tenantId, enabled:true, frequency:'daily', time:'02:00', timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone }
    m.schedules = m.schedules.filter(s => s.tenantId !== tenantId)
    m.backupSettings.localFolder = 'C:\\\\Contoso\\\\TenuVault Backups'
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, fn) }
    const api = ipcMain._invokeHandlers.get('api')
    handle('api', (event, req) => req.path === '/api/restore-safety'
      ? {status:200, headers:{'content-type':'application/json'}, body:new TextEncoder().encode('{"accountIds":[],"runs":[]}')}
      : api(event, req))
    handle('backups:effectiveAccess', () => ({ governed:false, available:true, mode:'operators', rights:{} }))
    handle('backups:copies', () => ({ pending:0, failed:0 }))
    handle('settings:joinManaged', () => { throw Error('Stop before sign-in') })
    handle('backups:managed', (_, id, request) => {
      if (id !== tenantId || request.action !== 'read') throw Error('Only Contoso service reads are allowed')
      const actor = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
      const offset = days => new Date(Date.now() + days * 86400000).toISOString()
      return {
        account:'tvlocal-' + tenantId, serviceVersion:version, desktopVersion:version, protocolVersion:1, schemaVersion:2,
        revision:3, policy:{ schedule, scope:{excluded:['Apps','ShellScripts']}, retentionDays:90, secondaryId:null },
        expires:m.license.tenants[0].expiresAt, savedKey:true, secondaryId:null, pending:0,
        running:false, stagingPending:false, transferring:false, interrupted:false, lastTick:new Date().toISOString(),
        last:{ time:backup.timestamp, backup:backup.id, status:'Completed' },
        reader:{ state:'verified', clientId:'29bdf940-1f30-4c44-95e3-cba17fd90f07', notAfter:offset(300), renewal:false },
        actor, operations:[{actor, action:'save', completed:true, time:offset(-2)}],
        lastUpdate:{version, time:offset(-1), result:'updated'}
      }
    })
    return tenantId
  })()`)

  const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:2, mobile:false})
  const card = `[...document.querySelectorAll('#settings-storage h3')].find(h => h.textContent === 'Shared administration').closest('div.rounded-3xl')`
  // Clip the native renderer surface to the card, splitting the connected view before Service identity.
  const crop = async name => {
    await evaluate('document.activeElement?.blur(); document.fonts.ready.then(() => true)')
    await sleep(400)
    const clip = await evaluate(`(() => {
      const c = ${card}, r = c.getBoundingClientRect()
      if (c.querySelector('[role=alert]') || c.querySelector('select').value !== '${tenant}') throw Error('Unexpected shared settings state')
      const nav = document.querySelector('nav[data-settings-sections]').getBoundingClientRect()
      const split = c.querySelector('fieldset h3')?.getBoundingClientRect().top
      const x = ('${name}' === 'shared-connect' ? nav.x : r.x) - 16
      const y = '${name}' === 'shared-schedule' ? split - 14 : r.y - 16
      const bottom = '${name}' === 'shared-status' ? split - 2 : r.bottom + 16
      return {x:x+scrollX, y:y+scrollY, width:r.right+16-x, height:bottom-y, scale:1}
    })()`)
    const { data } = await send('Page.captureScreenshot', { format:'png', clip, captureBeyondViewport:true })
    await writeFile(join(process.argv[2] ?? 'out/marketing', name + '.png'), Buffer.from(data, 'base64'))
    console.log('shot', name)
  }
  await send('Emulation.setScrollbarsHidden', {hidden:true})
  await size(1504, 800)
  await go('#/portal/settings?section=storage', 'Shared administration')
  await assertText('Connect to this computer’s service')
  await sleep(600)
  // Align the top of the card with the sticky Settings navigation.
  await evaluate(`window.scrollBy({top:${card}.getBoundingClientRect().top - 49, behavior:'instant'})`)
  await crop('shared-connect')
  await click('Connect to this computer’s service')
  await assertText('Service identity')
  await assertText('Shared schedule')
  await assertText('Save shared settings')
  await assertText('Last successful backup')
  await size(1600, 1540)
  await evaluate(`${card}.scrollIntoView({block:'center', behavior:'instant'})`)
  await crop('shared-status')
  await crop('shared-schedule')

  await send('Emulation.setScrollbarsHidden', {hidden:false})
  await size(1056, 812)
  await go('#/portal/onboarding', 'Join this computer’s shared setup')
  await evaluate(`[...document.querySelectorAll('summary')].find(s => s.innerText.includes('Join this computer')).click()`)
  await assertText('Load setup and continue to sign-in')
  await evaluate(`document.querySelector('details[open] input').focus()`)
  await send('Input.insertText', {text:tenant})
  await scrollAll(0)
  if (!await evaluate(`document.querySelector('details[open] input').value === '${tenant}' && !!document.querySelector('details[open] button:enabled')`)) throw Error('Join form is not ready')
  await screenshot('shared-join')
  await size(1440, 1000)
}
