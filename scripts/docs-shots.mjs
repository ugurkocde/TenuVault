/**
 * Documentation captures of the current Electron renderer, using fictional tenants.
 * See docs-site/SCREENSHOTS.md for the platform commands and DOCS_SHOTS_ONLY groups.
 * Uses the marketing harness's disposable profile. API responses are local fixtures;
 * no Microsoft sign-in, tenant write, email or webhook is performed.
 */
export async function captureDocs({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  // Empty initial workspaces are intentional: do not invent compliance assessments,
  // deployments or successful reviews to illustrate a feature's setup controls.
  await main.evaluate(`(() => {
    const req = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-shots.cjs')
    const { ipcMain } = req('electron')
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
    const tenantId = globalThis.__marketingMock.accounts[0].tenantId
    const app = { id:'11111111-1111-4111-8111-111111111111', name:'PowerShell', publisher:'Microsoft', version:'7.6.0', installContext:'system' }
    const source = { id:'55555555-5555-4555-8555-555555555555', tenantId, appName:'PowerShell', fileName:'PowerShell-capture.zip', bytes:123779448, sha256:'a'.repeat(64), keyId:'b'.repeat(32), createdAt:new Date().toISOString(), provenance:'intune-capture', format:'win32-source-zip', receipt:{schema:1,tenantId,appId:app.id,appType:'#microsoft.graph.win32LobApp',contentVersion:'1',contentFileId:'sha256:'+'c'.repeat(64),encryptedSha256:'d'.repeat(64),encryptedBytes:123779504} }
    handle('appSources:apps', () => ({apps:[app], fetchedAt:new Date().toISOString()}))
    handle('appSources:list', () => ({storeName:'TenuVault App Sources',sources:[source],warnings:[]}))
    handle('appSources:restoreReview', () => ({settingsHash:'a'.repeat(64),observedAt:source.createdAt,currentSettings:false,name:app.name,version:app.version,publisher:app.publisher,installCommand:'setup.exe /quiet',uninstallCommand:'setup.exe /uninstall',runAs:'system',detectionRules:1,requirementRules:0,blocker:null}))
    const previous = ipcMain._invokeHandlers.get('api')
    const json = value => ({ status: 200, statusText: 'OK', headers: {'content-type':'application/json'}, body: new TextEncoder().encode(JSON.stringify(value)) })
    ipcMain.removeHandler('api')
    ipcMain.handle('api', (event, request) => {
      const body = request.body ? JSON.parse(new TextDecoder().decode(request.body)) : {}
      const path = request.path.split('?')[0]
      if (path === '/api/restore-journal') return json({records:[]})
      if (path === '/api/sync') {
        const M = globalThis.__marketingMock
        if (body.action === 'policies') return json({source:[{id:'sample-defender', name:'WIN - Defender Antivirus - Baseline', folder:'ConfigurationPolicies', platforms:'windows10', lastModifiedDateTime:null}]})
        if (body.action === 'targets') return json({multiple:true, targets:M.accounts.filter(a => a.tenantId !== body.tenantId).map(a => ({tenantId:a.tenantId, eligible:true, multiple:true, reason:'msp'}))})
        if (body.action === 'status') return json({targets:[]})
        return json({runs:[]})
      }
      if (path === '/api/reports') return json({licensed:true, runtimeNote:'Automatic reports run while TenuVault is running and you are signed in.', reports:[], settings:{recipients:[], afterScheduledBackup:false, skipEmpty:true, includeValues:true, includeActors:true, attachment:'pdf', lastAutomatic:null}})
      if (path === '/api/scores') return json({tenantId:body.tenantId, tenantName:'Contoso Ltd', formula:'Score = matching capabilities / evaluated capabilities', staleAfterDays:7, scoringChanged:false, frameworks:[]})
      if (path === '/api/hygiene') return json({rules:[], scans:[], findings:[], total:0})
      if (path === '/api/standards') return json({customizations:[], standards:[], adoptions:[]})
      if (path === '/api/promotion') return json({promotions:[], source:[], destination:[]})
      if (path === '/api/baseline-upgrades') return json({installs:[], upgrades:[], runs:[]})
      if (path === '/api/custom-baselines') return json({baselines:[], deployments:[], comparisons:[], snapshots:[]})
      if (path === '/api/health-review') {
        if (body.action === 'list-findings') return json({findings:[]})
        if (body.action === 'list-runs') return json({runs:[]})
        return json({schedule:null, readiness:{state:'disabled', message:'Review schedule is off.', signedIn:true, licensed:true, note:'Scheduled reviews run while TenuVault is running.'}, lastRun:null, counts:{critical:0, high:0, medium:0, low:0, unknown:0}, thresholds:{backupWarningHours:24, backupCriticalHours:48}, endpoints:[]})
      }
      return previous(event, request)
    })
    // Settings import and export: a file from another admin with one connected tenant (Contoso)
    // and one that is not connected here yet. Nothing is read from disk or applied.
    const other = { tenantId:'6b2e9d41-5c7a-4f3e-9a8d-2c1f7e4b9a35', name:'Litware Dev', clientId:'3d7a1f9c-2e5b-4c8d-a6f4-9b0e1c7d2a58', storage:{ kind:'azure', storageAccountName:'stlitwarebackups', subscriptionId:'0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', resourceGroupName:'rg-tenuvault', location:'westeurope' } }
    const transferPreview = { importId:'docs-import', exportedAt:new Date(Date.now() - 3600000).toISOString(), appVersion:'0.6.0', skipped:[], groups:[
      { id:'app', title:'This computer', connected:true, items:[
        { id:'app:retentionDays', label:'Keep backups for', current:'30 days', next:'90 days', status:'change', selected:true },
        { id:'app:nightlyUpdates', label:'Get nightly builds', current:'Off', next:'On', status:'change', warning:'This switches this computer between stable releases and nightly builds.', selected:false },
        { id:'app:keepRunningInTray', label:'Keep running in the menu bar when I close the window', current:'On', next:'On', status:'same', selected:false },
        { id:'app:appearance', label:'Appearance', current:'Use system setting', next:'Dark', status:'change', selected:true },
      ] },
      { id:tenantId, title:'Contoso Ltd', detail:'contoso.onmicrosoft.com', connected:true, items:[
        { id:tenantId + ':service:conditionalAccess', label:'Entra ID: Conditional Access', current:'Off', next:'On', status:'change', selected:true },
        { id:tenantId + ':backupScope', label:'What is backed up', current:'Everything except apps', next:'Everything', status:'change', selected:true },
        { id:tenantId + ':schedule', label:'Backup schedule', current:'Off', next:'Daily at 02:00', status:'change', warning:'If another computer also runs this schedule, the tenant is backed up twice. Usually one computer, or cloud backups, runs the schedule.', selected:false },
      ] },
      { id:other.tenantId, title:'Litware Dev', connected:false, notice:'This tenant is not connected on this computer, so its settings are skipped.', items:[], setup:other },
    ] }
    // The service check that tells the wizard and Settings whether the TenuVault app can be used.
    handle('auth:tenuvaultAppAvailable', () => true)
    handle('setup:checkPermissions', () => ({missing:[]}))
    handle('setup:clipboardIds', () => null)
    handle('settings:import', () => transferPreview)
    handle('settings:preview', () => transferPreview)
    globalThis.__marketingMock.noMaa = true
  })()`)
  await send('Emulation.setDeviceMetricsOverride', {width:1440, height:1000, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false})
  const capture = async (name, route, text) => {
    await go(route, text)
    await sleep(1000)
    await scrollAll(0)
    await evaluate('document.fonts.ready.then(() => true)')
    if (name === 'license' && await evaluate("document.body.innerText.includes('Your saved key is not active')")) throw new Error("Active license fixture shows an inactive key")
    await screenshot(name)
  }
  const captureCloud = async () => {
    // Use the example Azure-backed tenant so the handoff has its storage prerequisites.
    await evaluate(`window.tenuvault.storage.setItem('tenuvault_selected_tenant', '2')`)
    await evaluate('location.reload()')
    await sleep(1500)
    await send('Emulation.setDeviceMetricsOverride', {width:1440, height:1800, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false})
    await go('#/portal/backup?tab=schedule', 'Automatic backups')
    await click('In Azure, no computer needed')
    await assertText('Deploy to Azure')
    await scrollAll(0)
    await screenshot('backup-cloud')
    await evaluate(`window.tenuvault.storage.setItem('tenuvault_selected_tenant', '1')`)
    await evaluate('location.reload()')
    await sleep(1500)
    await send('Emulation.setDeviceMetricsOverride', {width:1440, height:1000, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false})
  }
  const captureDrill = async () => {
    // Recovery drill: fictional Contoso items and a timed run from the drill demo; nothing is restored or deleted.
    await main.evaluate(`(() => { const M = globalThis.__marketingMock; M.drillDemo = true; M.stepMs = 200; return true })()`)
    await go('#/portal/backup?tab=drill', 'Backup and target')
    await click('Choose items')
    await assertText('Conditional Access policies')
    for (const name of ['WIN - Defender Antivirus - Baseline', 'WIN - BitLocker - Baseline', 'WIN - Windows Hello for Business', 'WIN - Compliance - Device Health', 'WIN - Compliance - Password', 'WIN - Wi-Fi - Contoso Corp', 'WIN - Update Ring - Broad', 'IOS - Restrictions']) {
      await evaluate(`[...document.querySelectorAll('label')].find(l => l.innerText.includes(${JSON.stringify(name)}))?.querySelector('[role="checkbox"]')?.click()`)
    }
    const scrollTo = (text) => evaluate(`[...document.querySelectorAll('h2, h3')].find(e => e.innerText.trim() === ${JSON.stringify(text)})?.scrollIntoView({block:'start'})`)
    await scrollTo('Recovery drill')
    await screenshot('recovery-drill-items')
    await click('Start timed drill')
    await assertText('What this drill does not prove', 30000)
    await evaluate(`[...document.querySelectorAll('button[aria-expanded]')].find(b => b.innerText.includes('WIN - Wi-Fi - Contoso Corp'))?.click()`)
    await scrollTo('Timed restore')
    await screenshot('recovery-drill-result')
    await main.evaluate(`globalThis.__marketingMock.drillDemo = false`)
  }
  const context = { main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }
  switch (process.env.DOCS_SHOTS_ONLY) {
    case 'drill': return captureDrill()
    case 'azure-sync': return (await import('./docs-azure-sync-shots.mjs')).captureAzureSync(context)
    case 'backups': return (await import('./docs-backup-shots.mjs')).captureBackups(context)
    case 'restore': return (await import('./docs-restore-shots.mjs')).captureRestore(context)
    case 'oib': return (await import('./docs-restore-shots.mjs')).captureOib(context)
    case 'workflows': return (await import('./docs-workflows-shots.mjs')).captureWorkflows(context)
    case 'setup': return (await import('./docs-setup-shots.mjs')).captureSetup(context)
    case 'windows': return (await import('./docs-windows-shots.mjs')).captureWindows(context)
  }
  if (process.env.DOCS_SHOTS_ONLY === 'schedule') {
    const route = '#/portal/backup?tab=schedule'
    const metrics = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: Number(process.env.MARKETING_SCALE ?? 2), mobile: false,
    })
    const setValue = (id, value) => evaluate(`(() => {
      const field = document.getElementById(${JSON.stringify(id)})
      const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSON.stringify(value)})
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    })()`)
    const radio = frequency => evaluate(`document.getElementById('schedule-frequency-${frequency}').click()`)
    const [earlyTime, lateTime] = await evaluate(`['02:00', '14:00'].map(time =>
      new Date('2000-01-01T' + time + ':00Z').toLocaleTimeString(undefined, {hour:'2-digit', minute:'2-digit', timeZone:'UTC'}))`)
    const shot = async name => {
      await scrollAll(0)
      await screenshot(name)
    }
    await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion', value:'reduce'}]})

    await main.evaluate(`(() => {
      const req = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-shots.cjs')
      const { ipcMain } = req('electron')
      const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
      const M = globalThis.__marketingMock
      M.preferences.closedAppBackups = true
      handle('backgroundLaunch:status', () => ({supported:true, active:true}))
      handle('backgroundLaunch:retry', () => ({supported:true, active:true}))
      const appInfo = ipcMain._invokeHandlers.get('app:info')
      ipcMain.removeHandler('app:info')
      ipcMain.handle('app:info', async (event, ...args) => ({...await appInfo(event, ...args), platform:'win32'}))
      handle('schedules:set', () => { throw new Error('Screenshot fixture must not save a schedule') })
    })()`)

    await metrics(1440, 1720)
    await capture('backup-schedule', route, 'Next runs')

    await evaluate(`(() => {
      const daily = document.getElementById('schedule-frequency-daily')
      daily.focus()
      daily.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true}))
    })()`)
    if (!await evaluate(`document.activeElement?.id === 'schedule-frequency-weekly'
      && document.activeElement?.getAttribute('aria-checked') === 'true'`)) throw new Error('Arrow key did not select and focus Weekly')
    for (const day of ['Monday', 'Wednesday', 'Friday', 'Sunday']) {
      await evaluate(`document.querySelector('#schedule-weekdays-label + div button[aria-label="${day}"]').click()`)
    }
    await click('Add time')
    await assertText(`Mon, Wed, Fri at ${earlyTime} and ${lateTime}`)
    const timeRowsAligned = await evaluate(`(() => {
      const first = document.getElementById('schedule-time').getBoundingClientRect()
      const second = document.getElementById('schedule-time-2').getBoundingClientRect()
      return first.left === second.left && first.right === second.right
    })()`)
    if (!timeRowsAligned) throw new Error('Schedule time inputs are different widths')
    await shot('backup-schedule-weekly')

    await metrics(900, 1100)
    const narrow = await evaluate(`(() => {
      const group = document.getElementById('schedule-frequency')
      const times = document.getElementById('schedule-time')
      const days = document.getElementById('schedule-weekdays-label')
      return innerWidth === 900 && days.getBoundingClientRect().top > times.getBoundingClientRect().bottom
        && group.scrollWidth <= group.clientWidth && [...group.querySelectorAll('button')].every(button => button.scrollWidth <= button.clientWidth)
        && document.documentElement.scrollWidth <= innerWidth
    })()`)
    if (!narrow) throw new Error('Schedule fields overflow or do not stack at 900px')
    console.log('Schedule layout verified at 900px')
    await metrics(1440, 1720)

    await radio('interval')
    await setValue('schedule-interval', '6')
    await assertText(`Every 6 hours from ${earlyTime}`)
    await shot('backup-schedule-interval')

    await radio('monthly')
    await setValue('schedule-month-day', '-1')
    await click('More options')
    await setValue('schedule-zone', 'America/New_York')
    await evaluate("document.getElementById('schedule-blackout').click()")
    await assertText('Monthly on the last day')
    await metrics(1440, 1900)
    await shot('backup-schedule-monthly-options')

    await click('In Azure, no computer needed')
    await assertText('Setup method')
    if (await evaluate(`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Add time')`))
      throw new Error('Azure template offered another time')
    await setValue('cloud-setup-method', 'script')
    await click('Add time')
    await assertText("-Frequency Daily -Times '02:00','14:00'")
    await setValue('cloud-setup-method', 'template')
    if (await evaluate("!!document.getElementById('cloud-time-2')")) throw new Error('Azure template retained an extra time')
    console.log('Azure template and script time limits verified')

    await main.evaluate(`(() => {
      const M = globalThis.__marketingMock
      const tenantId = M.accounts[0].tenantId
      M.accounts = M.accounts.filter(account => account.tenantId === tenantId)
      M.license = { ...M.license, hasKey:false, plan:'community', tenantLimit:1, communityTenantId:tenantId,
        tenants:M.license.tenants.map(tenant => tenant.tenantId === tenantId
          ? {...tenant, plan:'community', source:'community', tenants:1, expiresAt:null, shared:false}
          : {...tenant, plan:null, entitled:false}) }
      M.schedules = M.schedules.map(schedule => {
        if (schedule.tenantId !== tenantId) return schedule
        const nextRun = new Date(schedule.nextRunAt)
        nextRun.setDate(nextRun.getDate() + (8 - nextRun.getDay()) % 7)
        return {...schedule, frequency:'weekly', weekday:1, nextRunAt:nextRun.toISOString()}
      })
    })()`)
    await evaluate('location.reload()')
    await sleep(1500)
    await assertText('Multiple days')
    const weeklyWarning = 'A weekly schedule can leave up to six days of changes unprotected.'
    await assertText(weeklyWarning)
    await radio('daily')
    await evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Save'
      && button.closest('div.rounded-3xl')?.querySelector('h2')?.textContent === '3 · Automatic backups').click()`)
    await assertText('Daily and flexible backup schedules')
    if (await evaluate(`document.body.innerText.includes(${JSON.stringify(weeklyWarning)})`))
      throw new Error('Community weekly warning is visible alongside the upgrade note')
    await shot('backup-schedule-community')

    await metrics(1440, 1400)
    await capture('settings-background', '#/portal/settings?section=background', 'Run scheduled backups when TenuVault is closed')
    return
  }
  if (process.env.DOCS_SHOTS_CLOUD_ONLY === '1') return captureCloud()
  await capture('tenants-overview', '#/portal/overview', 'All tenants')
  await capture('dashboard', '#/portal/dashboard', 'Policies protected')
  await capture('tenant-management', '#/portal/tenants', 'Contoso Ltd')
  await capture('backup-history', '#/portal/backup', 'Backup Timeline')
  await click('Run Backup')
  await assertText('Start backup')
  await screenshot('backup-scope')
  await send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27})
  await send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27})
  await capture('backup-schedule', '#/portal/backup?tab=schedule', 'Automatic backups')
  await capture('restore-backup', '#/portal/backup?tab=restore', 'Choose a backup')
  await evaluate(`document.querySelector('[role="option"]').click()`)
  await assertText('Select all')
  await screenshot('restore-selection')
  await click('Select all')
  await click('Next')
  await screenshot('restore-method')
  await click('Review')
  await assertText('Restore 1 item')
  await screenshot('restore-review')
  await captureDrill()
  await capture('drift-results', '#/portal/drift', 'WIN - Defender Antivirus - Baseline')
  await capture('audit-log', '#/portal/audit', 'Audit Log')
  // The 0.6 wizard has four steps: Connect, Check, Storage and First backup. Connect starts with the
  // sign-in method; the own app registration path opens "Create your TenuVault app registration".
  const draft = value => evaluate(`window.tenuvault.storage.setItem('tenuvault.onboarding.draft', JSON.stringify(${JSON.stringify({ method: "ownApp", savedAt: Date.now(), ...value })}))`)
  // These actions sit under "Can't sign in as an admin here?", which starts closed.
  const openAdminHelp = () => evaluate(`[...document.querySelectorAll('[data-tenant-connect] details')].find(d => d.querySelector('summary')?.innerText.includes('admin here')).open = true`)
  // The wizard images keep the docs-site size of 1440 by 900 pixels; the other captures are twice that.
  const wizardSize = () => send('Emulation.setDeviceMetricsOverride', {width:1440, height:900, deviceScaleFactor:1, mobile:false})
  const pageSize = () => send('Emulation.setDeviceMetricsOverride', {width:1440, height:1000, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false})
  const connectDraft = {step:0, tenant:'', clientId:'', displayName:'', account:null, services:{intune:{access:'restore'}}}
  await draft(connectDraft)
  await wizardSize()
  await capture('setup-connect', '#/portal/onboarding', 'Create your TenuVault app registration')
  await pageSize()
  await capture('license', '#/license', 'License')
  for (const [section, text] of [['signin','Sign-in'], ['storage','Encryption key'], ['background','Run scheduled backups when TenuVault is closed'], ['appearance','Appearance'], ['branding','PDF branding'], ['transfer','Import settings']]) {
    await capture('settings-' + section, '#/portal/settings?section=' + section, text)
  }
  // Taller window so each dialog shows all of its rows.
  await send('Emulation.setDeviceMetricsOverride', {width:1440, height:1700, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false})
  await click('Export settings')
  await assertText('Include connection details')
  await screenshot('settings-transfer-export')
  await click('Cancel')
  await click('Import settings')
  await assertText('Review settings from the file')
  await screenshot('settings-transfer-review')
  await click('Cancel')
  await send('Emulation.setDeviceMetricsOverride', {width:1440, height:1000, deviceScaleFactor:Number(process.env.MARKETING_SCALE ?? 2), mobile:false})
  await capture('reports', '#/portal/reports', 'New change report')
  await capture('governance', '#/portal/governance', 'Export evidence pack')
  await capture('hygiene', '#/portal/governance/hygiene', 'Conflicts and hygiene')
  await capture('customizations', '#/portal/governance/customizations', 'Customizations')
  await capture('changes', '#/portal/changes', 'Dev to Prod')
  await capture('baseline-upgrades', '#/portal/changes/baseline-upgrades', 'Installed baselines')
  await capture('operations', '#/portal/operations', 'Review now')
  await capture('frameworks-light', '#/portal/frameworks', 'Frameworks')
  await capture('custom-baselines', '#/portal/baselines', 'My baselines')
  await capture('sync', '#/portal/sync', 'Copy to Tenants')
  await captureCloud()
  await draft(connectDraft)
  await wizardSize()
  await go('#/portal/onboarding', 'Create your TenuVault app registration')
  await openAdminHelp()
  await click('I already have an app registration')
  await assertText('Sign in to your tenant')
  await screenshot('setup-signin')
  await go('#/portal/dashboard', 'Policies protected')
  // The Storage step resumes a sign-in of a tenant that is not saved yet, so it uses the fictional
  // Litware Dev tenant. A saved tenant such as Contoso would end the draft and start over.
  const litware = {tenantId:'6b2e9d41-5c7a-4f3e-9a8d-2c1f7e4b9a35', clientId:'3d7a1f9c-2e5b-4c8d-a6f4-9b0e1c7d2a58', username:'admin@litwaredev.onmicrosoft.com', name:'Megan Bowen'}
  await main.evaluate(`globalThis.__marketingMock.accounts.push(${JSON.stringify(litware)})`)
  await draft({step:2, services:{intune:{access:'restore'}}, tenant:'litwaredev.onmicrosoft.com', clientId:litware.clientId, displayName:'Litware Dev', account:litware, signedInAt:Date.now()})
  await go('#/portal/onboarding', 'Where should backups go?')
  await sleep(4000)
  await scrollAll(0)
  await evaluate('document.fonts.ready.then(() => true)')
  await screenshot('setup-storage')
  await pageSize()
  await main.evaluate(`globalThis.__marketingMock.accounts.pop()`)
  await capture('app-backup-apps', '#/portal/app-backup', 'PowerShell')
  await capture('app-backup-installers', '#/portal/app-backup/versions', 'PowerShell')
  await click('Restore to tenant…')
  await assertText('Restore unassigned app')
  await screenshot('app-backup-restore')
  await send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27})
  await send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27})
  // A new admin sets up from a file another admin exported with its connection details.
  await draft(connectDraft)
  await wizardSize()
  await go('#/portal/onboarding', 'Create your TenuVault app registration')
  await openAdminHelp()
  await click('Another admin sent you a setup file?')
  await assertText('From a setup file')
  // Show the tenant, app registration and storage account the notice names.
  await evaluate(`document.querySelectorAll('[role="note"] details').forEach(d => { d.open = true })`)
  await sleep(600)
  await scrollAll(0)
  await screenshot('setup-from-file')
}
