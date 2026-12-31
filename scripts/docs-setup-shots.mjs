/** Run via DOCS_SHOTS=1 DOCS_SHOTS_ONLY=setup node scripts/marketing-shots.mjs out/docs-setup. */
export async function captureSetup({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 2, mobile: false,
  })
  const capture = async (name, route, text) => {
    await go('#/' + route, text)
    await evaluate('document.fonts.ready.then(() => true)')
    await scrollAll(0)
    await screenshot(name)
  }
  await size(1360, 960)
  await capture('dashboard', 'portal/dashboard', 'Policies protected')
  await size(1440, 930)
  await main.evaluate(`(() => {
    const { ipcMain } = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs.cjs')('electron')
    const stub = (channel, value) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => value)
    }
    stub('diagnostics:status', {state:'unasked', policy:false, reminder:{setup:false, signin:false}})
    stub('updates:status', {state:'disabled'})
    const M = globalThis.__marketingMock
    Object.assign(M.preferences, {autoUpdate:false, autoUpdateManaged:true})
  })()`)
  await capture('updates-managed', 'portal/settings?section=updates', 'Your organization manages updates')
  await capture('setup-diagnostics', 'portal/settings?section=about', 'Share setup diagnostics')
  await size(1100, 880)
  const draft = {method:'ownApp', step:0, services:{intune:{access:'restore'}}, savedAt:Date.now()}
  await evaluate(`window.tenuvault.storage.setItem('tenuvault.onboarding.draft', JSON.stringify(${JSON.stringify(draft)}))`)
  await go('#/portal/onboarding', 'Create your TenuVault app registration')
  await evaluate(`[...document.querySelectorAll('[data-tenant-connect] summary')].find(e => e.innerText.includes('admin here')).click()`)
  await assertText('Copy instructions for my admin')
  await screenshot('setup-handoff')
  await click('Another admin sent you a setup file?')
  await assertText('From a setup file')
  await evaluate(`document.querySelectorAll('[role="note"] details').forEach(d => { d.open = true })`)
  await screenshot('setup-from-file')

  // Only the license fixture and the profiles on this disposable installation change.
  const profile = await main.evaluate(`(() => {
    const M = globalThis.__marketingMock
    M.accounts = M.accounts.slice(0, 1)
    M.schedules = M.schedules.slice(0, 1)
    M.license.tenants = M.license.tenants.slice(0, 1)
    Object.assign(M.license, {plan:'pro', tenantLimit:2})
    Object.assign(M.license.tenants[0], {plan:'pro', tenants:2})
    return M.tenants[0]
  })()`)
  await evaluate(`window.tenuvault.storage.setItem('tenuvault_tenants', ${JSON.stringify(JSON.stringify([profile]))})`)
  await evaluate(`location.hash = '#/license'; location.reload()`)
  await sleep(1400)
  await capture('license-sharing', 'license', 'Let other admins')
  await main.evaluate(`(() => {
    const M = globalThis.__marketingMock
    const end = new Date(Date.now() + 9 * 86400000).toISOString()
    Object.assign(M.license, {hasKey:false, keyState:'none', keyHint:null, trial:true, trialEndsAt:end,
      tenantTrialsEnabled:true, tenantTrialPolicy:{days:14, extensionDays:14, extensionWindowDays:5, extensionGraceDays:14}})
    Object.assign(M.license.tenants[0], {source:'trial', trial:true, trialAcknowledged:true,
      canEnd:true, shared:null, trialEndsAt:end, expiresAt:end, validUntil:end})
  })()`)
  await evaluate('location.reload()')
  await sleep(1400)
  await capture('license-trial', 'license', 'Use Community instead')
}
