/**
 * DOCS_SHOTS=1 DOCS_SHOTS_ONLY=backups node scripts/marketing-shots.mjs out/docs-backups
 * Uses the disposable documentation profile. The Windows options, health reports, tenant
 * inventories, saved installers and changes come from fixtures. No backup or restore is run.
 */
import { buildSync } from 'esbuild'

export async function captureBackups({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  const bundle = buildSync({ entryPoints: ['test/fixtures/services-health.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
  const { healthScene } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))
  const health = scene => {
    const report = healthScene(scene)
    if (scene === 'reader-lost-access') {
      const area = report.services.find(service => service.id === 'intune').areas.find(area => area.id === 'configuration')
      area.losses.push({ ...area.losses[0], folder: 'CompliancePolicies' })
    }
    return main.evaluate(`globalThis.__marketingMock.health = ${JSON.stringify(report)}`)
  }
  await health('entra-backup-types')
  await main.evaluate(`(() => {
    const { ipcMain } = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-shots.cjs')('electron')
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
    const M = globalThis.__marketingMock
    const services = ['intune', 'entra', 'conditionalAccess']
    M.preferences.closedAppBackups = true
    M.backupSettings.localFolder = 'TenuVault Backups'
    M.backupSettings.recoveryExported = true
    handle('backgroundLaunch:status', () => ({supported:true, active:true}))
    handle('backupReader:status', () => ({supported:true, available:true, windowsCredentials:true, services, reader:null}))
    handle('backups:scope', () => ({scope:{excluded:['Apps']}, saved:true, selection:{services}}))
    handle('health:check', () => M.health)
    handle('health:report', () => M.health)
    handle('services:status', tenantId => ({tenantId, checkedAt:null, modules:M.health.services.map(({id, enabled}) => ({id, enabled}))}))
    const app = { id:'22222222-2222-4222-8222-222222222222', name:'Visual Studio Code', publisher:'Microsoft', version:'1.110', modifiedAt:'2026-11-18T10:00:00Z' }
    const currentApps = ipcMain._invokeHandlers.get('appSources:apps')
    const catalog = ipcMain._invokeHandlers.get('appSources:list')
    handle('appSources:apps', async () => {
      const result = await currentApps()
      result.apps[0].modifiedAt = '2026-10-12T10:00:00Z'
      result.apps.push(app, { ...app, id:'33333333-3333-4333-8333-333333333333', name:'Company Portal', version:'5.2609', appType:'#microsoft.graph.macOSPkgApp' })
      return result
    })
    handle('appSources:list', async () => {
      const result = await catalog()
      const first = result.sources[0]
      result.sources.push({ ...first, id:'66666666-6666-4666-8666-666666666666', appName:app.name, fileName:'VSCode-capture.zip',
        bytes:112835022, createdAt:app.modifiedAt, receipt:{...first.receipt, appId:app.id} })
      return result
    })
    const previous = ipcMain._invokeHandlers.get('api')
    ipcMain.removeHandler('api')
    ipcMain.handle('api', (event, request) => {
      if (request.path !== '/api/backup-changes') return previous(event, request)
      const changes = [
        { id:'pin', folder:'CompliancePolicies', name:'Windows password requirements', change:'modified', typeLabel:'Compliance policies',
          fields:[{field:'passwordMinimumLength',oldValue:8,newValue:12}, {field:'passwordExpirationDays',oldValue:90,newValue:120}] },
        { id:'device', folder:'DeviceConfigurations', name:'Windows device restrictions', change:'modified', typeLabel:'Device configurations',
          fields:[{field:'cameraBlocked',oldValue:false,newValue:true}] }
      ]
      return {status:200, statusText:'OK', headers:{'content-type':'application/json'}, body:new TextEncoder().encode(JSON.stringify({changes}))}
    })
  })()`)
  const size = (height = 940, width = 1440) => send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false,
  })
  const open = async (path, text) => {
    await go('#/portal/' + path, text)
    await scrollAll(0)
    await evaluate('document.fonts.ready.then(() => true)')
  }
  const close = async () => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key:'Escape', code:'Escape', windowsVirtualKeyCode:27 })
    await sleep(250)
  }

  // Reload so the sidebar sees the same enabled services as the backup dialog.
  await evaluate('location.reload()')
  await sleep(1500)
  await send('Input.dispatchMouseEvent', {type:'mouseMoved', x:0, y:0})
  await size(750)
  await open('settings?section=storage', 'Encryption key')
  await screenshot('settings-storage')
  await size(1640)
  await open('settings?section=background', 'Set up the Backup Reader')
  await screenshot('settings-background')

  await size()
  await open('backup', 'Backup Timeline')
  await screenshot('backup-history')
  await click('Run Backup')
  await assertText('Start backup')
  await screenshot('backup-scope')
  await size(1520)
  await evaluate("document.querySelectorAll('input[name=backup-scope]')[2].click()")
  await click('Intune: Compliance')
  await evaluate(`[...document.querySelectorAll('[role=dialog] label')].find(l => l.innerText.startsWith('Compliance scripts')).querySelector('[role=checkbox]').click()`)
  await assertText('1 of 4 types')
  await screenshot('backup-custom-types')
  await close()

  await size()
  await click("What's covered")
  await assertText("What's covered in Intune")
  await evaluate("document.querySelector('[role=dialog] input[type=search]').focus()")
  await send('Input.insertText', {text:'ADMX'})
  await assertText('Import ADMX')
  await screenshot('backup-intune-coverage')
  await close()
  await click('View Changes')
  await click('Windows password requirements')
  await assertText('passwordMinimumLength')
  await screenshot('backup-comparison')
  await close()

  await size(1170)
  await open('backup?tab=schedule', 'Next runs')
  await evaluate("document.getElementById('schedule-frequency-weekly').click()")
  for (const day of ['Monday', 'Wednesday', 'Friday', 'Sunday']) {
    await evaluate(`document.querySelector('#schedule-weekdays-label + div button[aria-label="${day}"]').click()`)
  }
  await click('Add time')
  await assertText('Mon, Wed, Fri')
  await screenshot('backup-schedule')

  await size(914)
  await open('app-backup', 'Company Portal')
  await screenshot('app-backup-apps')
  await open('app-backup/versions', 'VSCode-capture.zip')
  await screenshot('app-backup-installers')
  await click('Restore to tenant…')
  await assertText('Restore unassigned app')
  await screenshot('app-backup-restore')
  await close()

  const services = 'settings?section=services'
  const toggleAreas = service => evaluate(`document.querySelector('[data-service="${service}"] [data-service-expand]').click()`)
  const showService = service => evaluate(`document.querySelector('[data-service="${service}"]').scrollIntoView({block:'start'})`)
  await size(856)
  await open(services, 'Backup services')
  await screenshot('backup-intune')
  await size(940)
  await toggleAreas('entra')
  await assertText('Optional areas')
  await showService('entra')
  await screenshot('backup-entra')
  await toggleAreas('entra')
  await size(1140)
  await toggleAreas('conditionalAccess')
  await assertText('Authentication strengths')
  await scrollAll(0)
  await screenshot('backup-conditional-access')

  await open('backup', 'Backup Timeline')
  await health('reader-expiring')
  await size(1000)
  await open(services, 'The certificate expires soon')
  await screenshot('backup-reader-expiring')
  await open('backup', 'Backup Timeline')
  await health('reader-lost-access')
  await size(1008)
  await open(services, 'The Backup Reader lost access')
  await toggleAreas('intune')
  await evaluate("document.querySelector('[data-area=configuration] [data-notice-tone] button').click()")
  await assertText('cannot read ConfigurationPolicies')
  await showService('intune')
  await screenshot('backup-reader-access')

  // Fabrikam uses Azure storage. Stop before deploying or saving a schedule.
  await evaluate("window.tenuvault.storage.setItem('tenuvault_selected_tenant', '2')")
  await evaluate('location.reload()')
  await sleep(1500)
  await size(1188)
  await open('backup?tab=schedule', 'Automatic backups')
  await click('In Azure, no computer needed')
  await assertText('Deploy to Azure')
  await screenshot('backup-cloud')
  await evaluate(`(() => {
    const field = document.getElementById('cloud-setup-method')
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(field, 'script')
    field.dispatchEvent(new Event('change', {bubbles:true}))
  })()`)
  await assertText('Copy setup command')
  await size(978)
  await scrollAll(100000)
  await screenshot('backup-cloud-script')
}
