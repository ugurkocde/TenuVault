/** Current release renderer with disposable Contoso data. See docs-site/SCREENSHOTS.md. */
export async function captureRestore({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  // Only the bundled Settings Explorer catalog is read. No tenant access, restore or CIS download.
  await main.evaluate(`(() => {
    const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/docs-shots.cjs")
    const { ipcMain } = req("electron")
    const M = globalThis.__marketingMock
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, fn) }
    handle('health:check', (_, tenantId) => ({ tenantId, clientId: M.accounts[0].clientId, granted: null, services: [] }))
    handle('services:status', (_, tenantId) => ({ tenantId, checkedAt: null, modules: ['entra', 'intune'].map(id => ({ id, enabled: true })) }))
    const previous = ipcMain._invokeHandlers.get('api')
    const json = data => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(data)) })
    const group = "Contoso Sales Devices"
    const policy = "WIN - Defender Antivirus - Baseline"
    const policies = [policy, "WIN - BitLocker - Baseline", "WIN - Windows Hello for Business"]
    const id = "00000000-0000-4000-8000-000000000010"
    handle("api", (event, request) => {
      const body = request.body ? JSON.parse(new TextDecoder().decode(request.body)) : {}
      const path = request.path.split('?')[0]
      if (path === "/api/oib" && body.action === "settings-explorer-usage") return json({ scannedAt: null, partial: false, policies: [] })
      if (path === "/api/frameworks" && body.action === "workspace-open") return json({
        workspace: { policies: [], reference: "", history: [], exceptions: [], deployments: [] }, activeJob: null
      })
      if (path === "/api/restore-safety") return json({ accountIds: [], runs: [] })
      if (path === "/api/restore-journal") return json({ records: [{
        key: "example", tenant: body.tenantId, at: new Date().toISOString(), label: policy,
        state: "uncertain", method: "POST", path: "deviceManagement/configurationPolicies"
      }] })
      if (path === "/api/list-backups") return json({ backups: M.backups[M.accounts[0].tenantId].slice(0, 6).map(backup => ({
        ...backup, totalPolicies: 4, size: 48200, counts: { Groups: 1, ConfigurationPolicies: 3 }, scope: null
      })) })
      if (path === "/api/list-backup-contents") return json({ content: { groups: [
        { folder: "Groups", label: "groups", area: "Groups", policies: [{ path: body.backupId + "/Groups/" + id + ".json", displayName: group }] },
        { folder: "ConfigurationPolicies", label: "Settings Catalog policies", area: "Devices", policies: policies.map((displayName, i) => ({ path: body.backupId + "/ConfigurationPolicies/" + i + ".json", displayName })) }
      ] } })
      if (path === "/api/restore-preview") return json({ items: body.paths.map(path => {
        if (path.includes('/Groups/')) return { path, name: group, blocker: "Groups are restored one at a time in a review step." }
        const automatic = !path.endsWith('/0.json')
        const name = policies[parseInt(path.split('/').pop(), 10)]
        return { path, name, snapshot: { name, settings: [] }, readiness: { automatic, externalArtifacts: [], missingMappings: [],
          manualActions: automatic ? [] : ['Cross-tenant copies are unassigned. Recreate group targeting, exclusions and filters in the target tenant after review.'] } }
      }) })
      if (path === "/api/restore-directory" && body.action === 'preview') return json({
        runId: "example", fingerprint: "example", rows: [{ key: "member", review: {
          principal: { id: "00000000-0000-4000-8000-000000000011", name: "Alex Wilber", type: "user" },
          resource: { id, name: group, type: "group" }, privilege: "member", scope: "tenant/group/" + id, approvals: ["directory-item"],
          notices: [], changes: [{ property: "present", before: false, after: true }], roleAssignable: false
        } }]
      })
      return previous(event, request)
    })
  })()`)
  const size = height => send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 2, mobile: false })
  const shot = async name => {
    await sleep(350)
    await evaluate('document.fonts.ready.then(() => true)')
    if (await evaluate("document.body.innerText.includes('Not available in the demo')")) throw new Error('Unmocked request before ' + name)
    await screenshot(name)
  }
  await evaluate('location.reload()')
  await sleep(1400)
  await go('#/portal/settings-explorer?q=cloud+block+level&setting=device_vendor_msft_policy_config_defender_cloudblocklevel', 'Scan tenant')
  await shot('settings-explorer')
  await go('#/portal/frameworks', 'Framework comparisons')
  await shot('frameworks-light')
  await go('#/portal/baselines', 'Company baseline from a backup')
  await shot('custom-baselines')
  await go('#/portal/settings?section=storage', 'Confirm not applied')
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText === 'Confirm applied').scrollIntoView({block:'center'})`)
  await shot('restore-write-history')
  const restore = async service => {
    await go('#/portal/backup?tab=restore&service=' + service, 'Choose a backup')
    await sleep(800)
    await scrollAll(0)
    if (service === 'intune') await shot('restore-backup')
    await evaluate("document.querySelector('[role=option]').click()")
    await assertText('Select all')
  }
  const selectDefender = async () => {
    await click('Settings Catalog policies')
    await assertText('WIN - Defender Antivirus - Baseline')
    await evaluate(`[...document.querySelectorAll('label')].find(l => l.innerText.includes('WIN - Defender Antivirus - Baseline')).querySelector('[role=checkbox]').click()`)
  }
  await restore('intune')
  await selectDefender()
  await shot('restore-selection')
  const search = text => evaluate(`(() => {
    const field = document.querySelector('[placeholder="Search by name or type"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(text)})
    field.dispatchEvent(new Event('input', { bubbles:true }))
  })()`)
  await search('Defender')
  await shot('restore-intune')
  await search('')
  await evaluate(`[...document.querySelectorAll('summary')].find(s => s.innerText.includes('Recovery readiness')).click()`)
  await assertText('External artifacts')
  await shot('restore-readiness')
  await click('Next')
  await assertText('How to restore')
  await size(980)
  await shot('restore-method')
  await size(1000)
  await click('Review')
  await assertText('Validate backup')
  await shot('restore-review')
  await click('Options')
  await evaluate(`document.querySelector('[role=group][aria-label] input[type=checkbox]').click()`)
  await scrollAll(100000)
  await shot('restore-destination')
  await click('Items')
  await assertText('Reviewed target dependencies')
  await scrollAll(0)
  await evaluate(`[...document.querySelectorAll('label')].find(l => l.innerText.includes('Reviewed target dependencies')).querySelector('textarea').select()`)
  await send('Input.insertText', { text: JSON.stringify([{ folder: 'Apps', sourceId: '11111111-1111-1111-1111-111111111111', targetId: '22222222-2222-2222-2222-222222222222' }]) })
  await shot('restore-dependencies')
  await go('#/portal/frameworks', 'Framework comparisons')
  await restore('all')
  await click('Groups')
  await click('Review this group')
  await click('Members and owners')
  await click('Preview directory changes')
  await assertText('Add Alex Wilber to Contoso Sales Devices')
  await evaluate(`document.querySelector('[aria-label="Directory changes"]').scrollIntoView({block:'center'})`)
  await shot('restore-group')

  // Simulate the approval handoff with the marketing harness. No request goes to Intune.
  await go('#/portal/frameworks', 'Framework comparisons')
  await main.evaluate('globalThis.__marketingMock.noMaa = false')
  await restore('all')
  await selectDefender()
  await click('Next')
  await click('Review')
  await assertText('Justification')
  await size(1120)
  await shot('maa-confirm')
  await click('Restore 1 item')
  await assertText('Submitted for approval')
  await size(1000)
  await shot('maa-submitted')
  await main.evaluate(`(() => {
    const M = globalThis.__marketingMock
    const tenantId = M.accounts[0].tenantId
    M.accounts = M.accounts.slice(0, 1)
    M.license = { ...M.license, hasKey:false, plan:'community', tenantLimit:1, communityTenantId:tenantId,
      tenants:[{...M.license.tenants[0], plan:'community', source:'community', tenants:1, expiresAt:null, shared:false}] }
  })()`)
  await evaluate('location.reload()')
  await sleep(1600)
  await size(1100)
  await go('#/portal/frameworks/cis-benchmarks', 'View sample report')
  await shot('cis-community')
}

/** Public GitHub catalog with an empty saved workspace and simulated comparisons. */
export async function captureOib({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  await main.evaluate(`(() => {
    const { ipcMain } = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-shots.cjs')('electron')
    const previous = ipcMain._invokeHandlers.get('api')
    const json = data => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(data)) })
    ipcMain.removeHandler('api')
    ipcMain.handle('api', (event, request) => {
      if (request.path === '/api/frameworks') return json({history: []})
      if (request.path === '/api/oib' && request.body) {
        const { action } = JSON.parse(new TextDecoder().decode(request.body))
        if (action === 'oib-comparisons') return json({ comparisons: [] })
        if (action === 'oib-assignment-snapshots') return json({ snapshots: [] })
        if (action === 'oib-conflict-scan-saved') return json({ scan: null })
        if (action === 'oib-runs') return json({ runs: [] })
      }
      return previous(event, request)
    })
  })()`)
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
  const shot = async name => {
    await sleep(500)
    await scrollAll(0)
    if (await evaluate("document.body.innerText.includes('Not available in the demo')")) throw new Error('Unmocked request before ' + name)
    await screenshot(name)
  }
  await go('#/portal/oib', 'Policy conflicts')
  await assertText('Versions: Windows', 60000)
  await shot('oib-home-light')
  await go('#/portal/oib/deploy', 'Select the operating systems')
  await click('Windows 11 devices')
  await shot('oib-new-platforms')
  await click('Continue')
  await click('Microsoft 365 E3, E5 or E7')
  await click('Defender for Endpoint is the primary antivirus')
  await click('Autopatch manages Windows Update deployment')
  await click('Continue')
  await assertText('Choose the policy types', 90000)
  await click('Continue')
  await assertText('Select the policies to deploy')
  await shot('oib-new-select')
  await go('#/portal/oib/manage/existing', 'OpenIntuneBaseline overview')
  await click('Windows 11 devices')
  await click('Compare')
  await assertText('Update available', 90000)
  await shot('oib-existing')
  await go('#/portal/oib/validate', 'OpenIntuneBaseline overview')
  await click('Windows 11 devices')
  await click('Continue')
  await assertText('Validate all', 90000)
  await click('Validate all')
  await assertText('Drift detected', 60000)
  await shot('oib-validate')
}
