/** Disposable Contoso desktop. Both the sync document and the scheduled job are examples. */
export async function captureAzureSync({ main, send, evaluate, go, click, assertText, screenshot, sleep }) {
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1460, deviceScaleFactor: 2, mobile: false })
  await main.evaluate(`(() => {
    const { ipcMain } = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-shots.cjs')('electron')
    const M = globalThis.__marketingMock
    const tenantId = M.accounts[0].tenantId
    const account = M.tenants[0].resources.storageAccountName
    const policy = { schedule: { tenantId, enabled: true, frequency: 'daily', time: '02:00', timeZone: 'Europe/Berlin' },
      retentionDays: 90, retentionMonths: 0, retentionYears: 0 }
    const local = { selection: { services: ['intune'] }, scope: { excluded: ['Apps'] } }
    const remote = { selection: { services: ['intune', 'conditionalAccess'] }, scope: { excluded: [] } }
    const status = () => ({ account, enabled: M.scene !== 'compare', owner: M.scene === 'publisher',
      problem: M.scene === 'damaged' ? 'damaged' : undefined })
    for (const name of ['settings:azure', 'settings:azureStatus', 'backups:scope']) ipcMain.removeHandler(name)
    ipcMain.handle('settings:azureStatus', status)
    ipcMain.handle('backups:scope', () => ({ ...remote, saved: true }))
    ipcMain.handle('settings:azure', (_, id, request) => {
      if (id !== tenantId || !['review', 'status'].includes(request.action)) throw Error('Unexpected sync operation')
      return { ...status(), policy, revision: 3, updated: '2026-12-10T10:00:00Z',
        preview: request.action === 'review' ? { local, remote, policy, id: 'example' } : undefined }
    })
  })()`)
  async function capture(name, selector) {
    await evaluate(`(${selector}).scrollIntoView({block:'center'})`)
    await sleep(500)
    const clip = await evaluate(`(() => {
      const r = (${selector}).getBoundingClientRect()
      if (r.y < 0 || r.bottom > innerHeight) throw Error('Card does not fit')
      return { x: Math.floor(r.x)-8, y: Math.floor(r.y)-8, width: Math.ceil(r.width)+16, height: Math.ceil(r.height)+16, scale: 1 }
    })()`)
    console.log(name, clip)
    await screenshot('azure-sync-' + name)
  }
  for (const [scene, text] of [['compare', 'Compare with Azure'], ['publisher', 'This profile manages the desktop'],
    ['damaged', 'sync record is damaged'], ['follower', 'The publishing profile manages']]) {
    await go('#/portal/overview', 'All tenants')
    await main.evaluate(`globalThis.__marketingMock.scene = '${scene}'`)
    await go('#/portal/settings?section=storage#azure-settings-sync', text)
    if (scene === 'compare') {
      await click('Compare with Azure')
      await assertText('Use Azure settings')
      await evaluate("document.querySelectorAll('#azure-settings-sync details').forEach(e => { e.open = true })")
    }
    await capture(scene, "document.getElementById('azure-settings-sync')")
  }
  await go('#/portal/backup?tab=schedule', 'Automatic backups')
  await assertText('The publishing profile manages')
  await capture('schedule', "document.querySelector('a[href$=\"#azure-settings-sync\"]').closest('.rounded-3xl')")
}
