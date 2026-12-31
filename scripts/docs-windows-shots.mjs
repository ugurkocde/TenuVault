import { buildSync } from 'esbuild'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Use the Windows capture command in docs-site/SCREENSHOTS.md after building the app.
// Settings and history use CDP crops. The join wizard uses the full frame.
export async function captureWindows({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  const bundle = buildSync({ stdin: { contents: `export * from './src/shared/managed-access'; export * from './src/shared/managed-backup'`,
    resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', write: false })
  const { effectiveRights, MANAGED_PROTOCOL, SERVICE_SCHEMAS } =
    await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))
  const projection = buildSync({ stdin: { contents: `export * from './src/main/managed-backup/status'; export * from './scripts/docs-shared-history'`,
    resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'iife', globalName: 'projection', write: false })
  const preview = process.platform === 'darwin' && process.env.DOCS_WINDOWS_PREVIEW === '1'
  if (preview) await evaluate(`Object.defineProperty(navigator, 'platform', { value: 'Win32' })`)
  const sid = n => "S-1-5-21-18471342-43759120-58291102-" + n
  const names = Object.fromEntries(["Service Admins", "Backup Team", "Audit Team", "Morgan Bell", "Alex Stone", "Taylor Hill", "Sam Reed"].map((name, i) =>
    [sid(1100 + i), { name: "CONTOSO\\" + name, sid: sid(1100 + i), kind: i < 3 ? "group" : "user" }]))
  const assignments = ["administrator", "backupOperator", "auditor", "viewer", "restoreOperator"].map((role, i) => ({
    role, workloads: i === 4 ? ["intune"] : ["intune", "entra"], sid: sid(1100 + i), sensitive: i ? [] : ["recovery.key"],
  }))
  const time = "2026-11-15T08:18:00Z"
  const snapshot = { revision: 3, assignments, lastSeen: { [sid(1100)]: time, [sid(1101)]: time }, matchedSids: [sid(1100)] }
  const activity = { entries: ["saveAccess", "run", "save", "notifications"].map((action, i) => ({
    id: 8 - i, actor: sid(1105), principal: names[sid(1105)], time: new Date(Date.parse(time) - i * 3600000).toISOString(), action,
    result: i === 1 ? "refused" : "succeeded", count: i === 1 ? 3 : 1,
    detail: i === 1 ? {} : i ? { revision: 2 } : { revision: snapshot.revision, added: [assignments[1]], removed: [{ ...assignments[1], role: "viewer" }] },
  })) }
  const tenant = await main.evaluate(`(() => {
    ${projection.outputFiles[0].text}
    const req = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-windows-shots.cjs')
    const { app, ipcMain } = req('electron')
    if ((process.platform !== 'win32' && !${preview}) || !req('node:path').basename(app.getPath('userData')).startsWith('tenuvault-marketing-')) throw Error('Use the disposable Windows capture runner')
    const m = globalThis.__marketingMock
    const { tenantId } = m.accounts[0]
    m.sharedHistory = () => { m.backups[tenantId] = m.backups[tenantId].map(projection.sharedHistoryRow) }
    const version = '0.7.1-nightly.20261229080000'
    const { names, snapshot, activity } = ${JSON.stringify({names, snapshot, activity})}
    const backup = m.backups[tenantId].find(b => b.type === 'scheduled' && b.status === 'Completed')
    m.revision = 3
    const schedule = { tenantId, enabled:true, frequency:'daily', time:'02:00', timeZone:'Europe/Berlin' }
    m.schedules = m.schedules.filter(s => s.tenantId !== tenantId)
    m.backupSettings.localFolder = 'C:\\\\Contoso\\\\TenuVault Backups'
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, fn) }
    const api = ipcMain._invokeHandlers.get('api')
    handle('api', (event, req) => req.path === '/api/restore-safety'
      ? {status:200, headers:{'content-type':'application/json'}, body:new TextEncoder().encode('{"accountIds":[],"runs":[]}')}
      : api(event, req))
    m.caller = '${sid(1105)}'
    m.access = { governed:false, available:true, mode:'operators', rights:{} }
    handle('backups:effectiveAccess', (_, id) => id === tenantId ? m.access : {governed:false, available:true, mode:'none', rights:{}})
    handle('backups:access', () => snapshot)
    handle('backups:activity', () => activity)
    handle('backups:resolvePrincipal', (_, id, value) => names[value] ?? Object.values(names).find(p => p.name.endsWith(value)))
    handle('backups:saveAccess', () => { throw Error('Access changed. Reload before saving.') })
    handle('backups:copies', () => ({ pending:0, failed:0 }))
    handle('settings:joinManaged', () => { throw Error('Stop before sign-in') })
    let channels = [{kind:'webhook', host:'alerts.contoso.example', hasSecret:true, signed:true}]
    handle('backups:saveChannels', (_, id, next) => {
      if (id !== tenantId) throw Error('Unexpected tenant')
      if (m.rejectSave) { m.rejectSave = false; throw Error('Channel save failed') }
      channels = next.map(c => ({kind:c.kind, host:new URL(c.url).host, hasSecret:!!c.headerValue, signed:!!c.signRequests}))
      return { ...m.lastStatus, channels }
    })
    handle('backups:runManaged', () => ({ ...m.lastStatus, running:true }))
    handle('backups:managed', (_, id, request) => {
      if (id !== tenantId || !['read','save'].includes(request.action)) throw Error('Unexpected service request')
      if (request.action === 'save') {
        m.policy = { ...request.policy, secondaryId:'folder', additionalId:'archive' }
        m.revision++
      }
      const actor = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
      const offset = days => new Date(Date.now() + days * 86400000).toISOString()
      const status = {
        policyUnreadable:m.policyUnreadable, account:'tvlocal-' + tenantId, serviceVersion:version, desktopVersion:version, protocolVersion:${MANAGED_PROTOCOL},
        schemaVersion:m.access.governed ? ${SERVICE_SCHEMAS.roles.multiple} : ${SERVICE_SCHEMAS.operators.multiple},
        mode:m.access.mode, caller:m.caller, callerName:names[m.caller]?.name, rights:m.access.governed ? m.access.rights : undefined, workloads:['intune','entra'],
        retentionDays:m.policyUnreadable ? undefined : 90,
        revision:m.revision, policy:m.policy ?? { schedule, selection:{services:["intune","entra","conditionalAccess"]}, scope:{excluded:['Apps','ShellScripts']}, retentionDays:90, secondaryId:"folder", additionalId:"archive" },
        copies:{pending:0, failed:0, destinations:[
          {destinationId:'folder', pending:0, failed:0, location:{kind:'folder', root:'D:\\\\Backup copies'}},
          {destinationId:'archive', pending:0, failed:0, location:{kind:'s3', bucket:'contoso-backups', prefix:'archive', format:'encrypted'}}
        ]},
        expires:m.license.tenants[0].expiresAt, savedKey:true, secondaryId:'folder', pending:0,
        running:false, stagingPending:false, transferring:false, interrupted:false, lastTick:new Date().toISOString(),
        last:{ time:backup.timestamp, backup:backup.id, status:'Completed' },
        reader:{ state:'verified', clientId:'29bdf940-1f30-4c44-95e3-cba17fd90f07', notAfter:offset(300), renewal:false },
        actor, operations:[{actor, action:'save', completed:true, time:offset(-2)}],
        lastUpdate:{version, time:offset(-1), result:'updated'}
      }
      status.lastSuccess = status.last
      projection.projectStatus(status, () => channels)
      if (m.access.governed && !m.access.rights['config.edit'] && (status.copies || status.policy?.secondaryId || status.policy?.additionalId)) throw Error('Destination details exposed')
      m.lastStatus = status
      return status
    })
    return tenantId
  })()`)

  const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:2, mobile:false})
  const card = `[...document.querySelectorAll('#settings-storage h3')].find(h => h.textContent === 'Shared administration').closest('div.rounded-3xl')`
  // Measure in the same page coordinates as the CDP clip. Use the text range
  // for full-width rows, including any checkbox but excluding trailing space.
  const controls = {}
  const measure = async (name, clip) => {
    const targets = {
      connect: ['button', 'Connect to this computer’s service'],
      heading: ['h3', 'Shared administration'],
      schedule: ['label', 'Run while users are signed out'],
      'operator-schedule': ['label', 'Run while users are signed out'],
      status: ['p', 'Last successful backup'],
      operators: ['p', 'All operators have full access.'],
      configuration: ['button', 'Verify with Microsoft'],
      notifications: ['button', 'Replace all channels'],
      administrator: ['button', 'Add assignment'],
      add: ['label', 'Intune'],
      confirm: ['strong', 'Export raw files and unredacted values'],
      join: ['summary', 'Join this computer’s shared setup'],
      viewer: ['section p', 'Sensitive permissions · None'],
      history: ['button', 'View Changes'],
      restore: ['section p', 'Intune · Status, Backup History, Backup Details, Restore'],
      activity: ['article strong', 'Added'],
      stale: ['button', 'Reload'],
    }
    const key = name.slice('shared-'.length)
    const [selector, label] = targets[key]
    const rect = await evaluate(`(() => {
      const clip = ${JSON.stringify(clip)}, label = ${JSON.stringify(label)}
      const root = ${key === 'join' || key === 'history' ? 'document' : card}
      const el = [...root.querySelectorAll('${selector}')].find(e => e.checkVisibility() &&
        (${['operators','status'].includes(key)} ? e.innerText.startsWith(label) : e.innerText.trim() === label))
      if (!el) throw Error('Missing focus target: ' + label)
      const range = document.createRange()
      range.selectNodeContents(el)
      if (${['operators','status'].includes(key)}) range.setEnd(el.firstChild, label.length)
      if ('${key}' === 'activity') range.setEndAfter(el.nextElementSibling)
      const r = el.matches('button') ? el.getBoundingClientRect() : range.getBoundingClientRect()
      const x = scrollX - clip.x, y = scrollY - clip.y
      const left = r.left + x - ('${key}' === 'join' ? 16 : 0)
      if (!r.width || !r.height || left < 0 || r.top+y < 0 || r.right+x > clip.width || r.bottom+y > clip.height) throw Error('Clipped: ' + label)
      return [left, r.top+y, r.right+x, r.bottom+y].map(n => Math.round(n * devicePixelRatio))
    })()`)
    controls[name] = { label, rect }
  }
  // Clip the native renderer surface to the card, splitting the connected view before Service identity.
  const capture = async (name, clip) => {
    await measure(name, clip)
    if (name === 'shared-connect') await measure('shared-heading', clip)
    const { data } = await send('Page.captureScreenshot', { format:'png', clip, captureBeyondViewport:true })
    await writeFile(join(process.argv[2] ?? 'out/marketing', name + '.png'), Buffer.from(data, 'base64'))
    console.log('shot', name)
  }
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
    await capture(name, clip)
  }
  await send('Emulation.setScrollbarsHidden', {hidden:true})
  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme', value:'light'}]})
  await evaluate("document.documentElement.classList.remove('dark')")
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
  // Keep the entire top margin below the sticky Windows title bar.
  await evaluate(`(() => {
    const c = ${card}, band = document.querySelector('.tv-window-drag-band')
    const top = (band?.getBoundingClientRect().height ?? 32) + 18
    window.scrollBy({top:c.getBoundingClientRect().top - top, behavior:'instant'})
    if (c.getBoundingClientRect().top - 16 < (band?.getBoundingClientRect().bottom ?? 0)) throw Error('Shared status is behind the title bar')
  })()`)
  await crop('shared-status')
  await evaluate(`${card}.scrollIntoView({block:'center', behavior:'instant'})`)
  const checkCopies = async () => {
    const labels = await evaluate(`[...${card}.querySelectorAll('label')].filter(l => l.querySelector('input:checked')).map(l => l.innerText)`)
    for (const name of ['D:\\Backup copies', 'contoso-backups/archive']) {
      if (!labels.some(label => label.includes(name))) throw Error('Missing selected destination ' + name)
    }
  }
  await checkCopies()
  await crop('shared-schedule')

  const shared = 'document.querySelector("[data-shared]")'
  const detail = async (name, target = shared, end, start) => {
    await evaluate(`document.activeElement?.blur(); ${target}.scrollIntoView({block:'center', behavior:'instant'}); document.fonts.ready.then(() => true)`)
    await sleep(450)
    const clip = await evaluate(`(() => {
      const c = ${target}, r = c.getBoundingClientRect()
      if (c.scrollWidth > c.clientWidth || document.documentElement.classList.contains('dark')) throw Error('Overflow or wrong theme')
      const top = ${start ? start + '.getBoundingClientRect().top' : 'r.top'}
      const bottom = ${end ? end + '.getBoundingClientRect().bottom' : 'r.bottom'}
      return {x:Math.floor(r.x + scrollX)-12, y:Math.floor(top + scrollY)-12,
        width:Math.ceil(r.width)+24, height:Math.ceil(bottom-top)+24, scale:1}
    })()`)
    await capture('shared-' + name, clip)
  }
  await detail('operators', shared, `${shared}.querySelector(':scope > fieldset > p')`)
  await size(1360, 1360)
  const press = async label => {
    const button = `[...${shared}.querySelectorAll('button:enabled')].find(b => b.innerText.trim() === ${JSON.stringify(label)})`
    for (let attempt = 0; attempt < 50 && !await evaluate(`!!(${button})`); attempt++) await sleep(100)
    await evaluate(`${button}.click()`)
    await sleep(200)
  }
  for (const assignment of assignments) {
    const scene = { administrator:'administrator', backupOperator:'schedule', auditor:'activity', viewer:'viewer', restoreOperator:'restore' }[assignment.role]
    const caller = names[assignment.sid].kind === 'user' ? assignment.sid : sid(1105)
    const rights = effectiveRights(assignments, [assignment.sid])
    const access = { governed:true, available:true, mode:'roles', rights, backupWorkloads:['intune','entra'] }
    await main.evaluate(`Object.assign(globalThis.__marketingMock, ${JSON.stringify({caller, access})})`)
    await go('#/portal/backup', 'Backup Timeline')
    await go('#/portal/settings?section=storage', 'Connect to this computer’s service')
    await press('Connect to this computer’s service')
    await assertText('Your access')
    if (scene === 'administrator') {
      await press('Configuration')
      await checkCopies()
      await detail('configuration')
      await press('Notifications')
      await press('Add channel')
      await detail('notifications')
      // Exercise the same draft and clear flows as the original Settings smoke run.
      await evaluate(`${shared}.querySelector('input[type=password]').value = 'https://hooks.contoso.example/channel'`)
      await main.evaluate('globalThis.__marketingMock.rejectSave = true')
      await press('Replace all channels')
      if (!await evaluate(`${shared}.querySelector('form [role=alert]') && ${shared}.querySelector('input[type=password]').value === 'https://hooks.contoso.example/channel'`)) throw Error('Channel draft lost after a failed save')
      await press('Replace all channels')
      await assertText('hooks.contoso.example')
      if (await evaluate(`!!${shared}.querySelector('input[type=password]')`)) throw Error('Channel draft retained after success')
      await press('Clear all channels')
      await press('Confirm · Clear all channels')
      if (await evaluate(`${shared}.innerText.includes('hooks.contoso.example')`)) throw Error('Channel was not cleared')
      await press('Access')
      await assertText('Service Admins')
      await detail(scene)
      await press('Add assignment')
      await evaluate(`(() => {
        const input = ${shared}.querySelector('form input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Sam Reed')
        input.dispatchEvent(new Event('input', { bubbles:true }))
      })()`)
      await press('Check account')
      await assertText('Sam Reed')
      await detail('add')
      await evaluate(`[...${shared}.querySelectorAll('input[type=checkbox]')].at(-1).click()`)
      await press('Review')
      await detail('confirm', shared, undefined, `${shared}.querySelector('legend')`)
      await press('Confirm')
      await assertText('A colleague changed access')
      await detail('stale', shared, `${shared}.querySelector('[role=alert]')`)
    } else if (scene === 'schedule' || scene === 'activity') {
      await press(scene === 'schedule' ? 'Schedule' : 'Activity')
      if (scene === 'activity') {
        await assertText('Taylor Hill')
        const rows = await evaluate(`[...${shared}.querySelectorAll('article')].map(e => e.innerText)`)
        if (!rows[0]?.includes('Revision ' + snapshot.revision) || !rows[1]?.includes('Refused') || rows[1].includes('Revision')) throw Error('Wrong activity revisions')
      }
      await detail(scene === 'schedule' ? 'operator-schedule' : scene)
      if (scene === 'schedule') {
        await evaluate(`${shared}.querySelector('input[type=checkbox]').click()`)
        await press('Save shared settings')
        const policy = await main.evaluate('globalThis.__marketingMock.policy')
        if (!policy || policy.schedule.enabled || policy.retentionDays !== 90) throw Error('Schedule save failed')
        await press('Status')
        await main.evaluate('globalThis.__marketingMock.policyUnreadable = true')
        await press('Reload shared settings')
        await assertText('cannot read the saved policy')
        if (!await evaluate(`[...${shared}.querySelectorAll('button')].find(b => b.innerText === 'Run now')?.disabled`)) throw Error('Unreadable policy allowed a run')
        await main.evaluate('globalThis.__marketingMock.policyUnreadable = false')
        await press('Reload shared settings')
        await press('Run now')
        await assertText('Running')
      }
    } else {
      await detail(scene, shared, `${shared}.querySelector('section').nextElementSibling`)
      if (scene === 'viewer') {
        await main.evaluate(`globalThis.__marketingMock.sharedHistory()`)
        await go('#/portal/backup', 'Hidden · Not compared')
        await sleep(500)
        await evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText.includes('Hidden · Not compared')).click()`)
        await assertText('Backup Details')
        // Native title tooltips are outside the CDP surface. Verify the wording quoted in the caption.
        const details = `document.querySelector('button:disabled[title="Requires Restore Operator for the selected workloads."]').closest('div.rounded-3xl')`
        if (!await evaluate(`${details}.innerText.includes('Not recorded') && !${details}.innerText.includes('0 KB')`)) throw Error('Unexpected shared backup size')
        await detail('history', details, `[...${details}.querySelectorAll('span')].find(s => s.innerText === 'Hidden · Not compared').closest('div.rounded-2xl')`)
      }
    }
  }
  await send('Emulation.setScrollbarsHidden', {hidden:false})
  await size(1056, 812)
  await go('#/portal/onboarding', 'Join this computer’s shared setup')
  await evaluate(`[...document.querySelectorAll('summary')].find(s => s.innerText.includes('Join this computer')).click()`)
  await assertText('Load setup and continue to sign-in')
  await evaluate(`document.querySelector('details[open] input').focus()`)
  await send('Input.insertText', {text:tenant})
  await scrollAll(0)
  if (!await evaluate(`document.querySelector('details[open] input').value === '${tenant}' && !!document.querySelector('details[open] button:enabled')`)) throw Error('Join form is not ready')
  await measure('shared-join', { x:0, y:0, width:1056, height:812 })
  await screenshot('shared-join')
  await writeFile(join(process.argv[2] ?? 'out/marketing', 'shared-controls.json'), JSON.stringify(controls, null, 2) + '\n')
  await size(1440, 1000)
}
