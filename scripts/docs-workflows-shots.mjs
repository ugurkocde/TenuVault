/**
 * DOCS_SHOTS=1 DOCS_SHOTS_ONLY=workflows node scripts/marketing-shots.mjs out/docs-workflows
 * Use the real renderer and the documentation harness's disposable Contoso workspace.
 * No channel, configuration, file, change set or report is saved.
 */
export async function captureWorkflows({ main, send, evaluate, go, click, assertText, scrollAll, screenshot, sleep }) {
  await main.evaluate(`(() => {
    const req = process.getBuiltinModule('module').createRequire(process.cwd() + '/docs-workflows.cjs')
    const { ipcMain } = req('electron')
    const M = globalThis.__marketingMock
    M.backupSettings.recoveryExported = true
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, fn) }
    const previous = ipcMain._invokeHandlers.get('api')
    const json = value => ({ status: 200, statusText: 'OK', headers: {'content-type':'application/json'}, body: new TextEncoder().encode(JSON.stringify(value)) })
    handle('api', (event, request) => {
      const body = request.body ? JSON.parse(new TextDecoder().decode(request.body)) : {}
      const path = request.path.split('?')[0]
      if (path === '/api/notifications') {
        if (body.action === 'get-card-layout') return json({ layout:{base:{}} })
        if (body.action === 'list-audit-categories') return json({ categories:[], source:'known' })
        return json({
          licensed:true, signedIn:true, runtimeNote:'Desktop alerts run only while TenuVault is running on this computer.',
          channels:[], rules:[], deliveries:[], watcherAlerts:null, watcherDeploy:null,
          auditWatch:{ enabled:false, intervalMinutes:15, categories:[], ignoreOwnChanges:true, includeActor:false, externalWatcher:false, conditionalAccess:{ enabled:false } }
        })
      }
      if (path === '/api/drift-attribution') return json({includeActors:false})
      if (path === '/api/baseline-upgrades' && body.action === 'sources') return json({
        runs:[{runId:'sample-run', platform:'windows', reference:'OpenIntuneBaseline Windows', createdAt:'2026-11-03T09:30:00Z', policies:8, recorded:false}]
      })
      if (path === '/api/promotion' && body.action === 'policies') return json({
        source:[{ id:'sample-defender', name:'WIN - Defender Antivirus - Baseline', folder:'ConfigurationPolicies', platforms:'windows10', lastModifiedDateTime:null }],
        destination:[]
      })
      if (path === '/api/audit/logs') {
        const data = M.audit[M.accounts[0].tenantId].filter(entry => entry.eventType !== 'POLICY_DRIFT_DETECTED')
        return json({data, total:data.length, pending:0, Coverage:{desktopWaiting:0, knownGaps:[], unassignedExcluded:0, incompleteDetails:0, unreadableFiles:0}})
      }
      return previous(event, request)
    })
    handle('documentation:schedule', () => ({enabled:false, format:'pdf', cadence:'each', keep:0}))
    handle('documentation:collect', () => ({
      handle:'docs-preview', collectedAt:new Date().toISOString(),
      sections:[
        ['intune', 'Settings Catalog and endpoint security', ['Windows security baseline', 'Limit access to removable drives']],
        ['intune', 'Device compliance policies', ['Windows device compliance', 'iOS compliance']],
        ['entra', 'Conditional Access', ['Require MFA for administrators', 'Block legacy authentication']],
        ['entra', 'Named locations', ['Head office']],
      ].map(([workload, label, rows], i) => ({
        workload, label, selectedFieldsOnly:false, status:'complete', warnings:[],
        items:rows.map((name, j) => ({ index:10*i+j, name, settings:6+j, assignments:2 })),
      }))
    }))
    handle('documentation:cancel', () => undefined)
  })()`)

  const size = (height = 940) => send('Emulation.setDeviceMetricsOverride', {
    width: 1400, height, deviceScaleFactor: Number(process.env.MARKETING_SCALE ?? 2), mobile: false,
  })
  const capture = async (name, route, text) => {
    await go('#/portal/' + route, text)
    await sleep(600)
    await scrollAll(0)
    await evaluate('document.fonts.ready.then(() => true)')
    await screenshot(name)
  }
  const fill = (selector, value) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)})
    field.dispatchEvent(new Event('input', { bubbles:true }))
  })()`)

  await size()
  await capture('audit-log', 'audit', 'Needs review')
  await go('#/portal/documentation', 'Load configurations')
  await click('Load configurations')
  await assertText('Create PDF')
  await click('Settings Catalog and endpoint security')
  await assertText('Windows security baseline')
  await screenshot('documentation-picker')
  await size(1360)
  await go('#/portal/alerts', 'Set up alerts')
  await click('Set up alerts')
  await assertText('Where alerts go')
  await click('Continue')
  await assertText('Backup and restore problems')
  await screenshot('alerts-setup')
  await click('Cancel')
  await go('#/portal/alerts/channels', 'Add channel')
  await click('Add channel')
  await assertText('Kind')
  await evaluate(`(() => {
    const field = document.querySelector('[role="dialog"] select')
    field.value = 'webhook'
    field.dispatchEvent(new Event('change', { bubbles:true }))
  })()`)
  await assertText('Splunk HEC')
  await evaluate(`document.querySelector('[data-webhook-preset="splunk-raw"] input').click()`)
  await assertText('HEC token')
  await screenshot('siem-splunk')
  await click('Cancel')
  await size()

  await go('#/portal/changes', 'WIN - Defender Antivirus - Baseline')
  await evaluate(`document.querySelector('tbody input[type="checkbox"]').click()`)
  await screenshot('changes')
  await capture('baseline-upgrades', 'changes/baseline-upgrades', 'Record an installed baseline')
  await go('#/portal/sync', 'WIN - Defender Antivirus - Baseline')
  await evaluate(`[...document.querySelectorAll('label')].find(l => l.innerText.includes('WIN - Defender Antivirus')).querySelector('input').click()`)
  await assertText('Copy 1 policy')
  await screenshot('sync')
  await click('Copy 1 policy')
  await assertText('Include assignments')
  await click('Fabrikam Inc')
  await click('Northwind Traders')
  await assertText('Review 2 tenants')
  await screenshot('sync-targets')
  await capture('governance', 'governance', 'Export evidence pack')
  await capture('hygiene', 'governance/hygiene', 'Scan latest backup')
  await capture('customizations', 'governance/customizations', 'Document customization')
  await size(1060)
  await capture('operations', 'operations', 'Review now')
  await capture('reports', 'reports', 'New change report')
  await size()
  await go('#/portal/reports/schedule', 'Set up scheduled reports')
  await click('Set up scheduled reports')
  await assertText('Reports to keep')
  await fill('input[type="number"]', '12')
  await screenshot('reports-schedule')
  await size(1250)
  await go('#/portal/drift', 'iOS - Compliance - Corporate')
  await fill('input[placeholder="Search policy or setting"]', 'iOS')
  await assertText('Clear filters')
  await click('iOS - Compliance - Corporate')
  await assertText('Changed settings')
  await screenshot('drift-results')
  await size()
  await capture('tenants-overview', 'overview', 'Fabrikam Inc')
  await go('#/portal/tenants', 'Tenant Management')
  await evaluate(`document.querySelector('[aria-label="Select Contoso Ltd"]').click()`)
  await evaluate(`document.querySelector('[aria-label="Select Fabrikam Inc"]').click()`)
  await assertText('2 tenants selected')
  await screenshot('tenant-management')
  await capture('settings-signin', 'settings?section=signin', 'Change storage')
  await capture('settings-branding', 'settings?section=branding', 'PDF branding')
  await capture('settings-transfer', 'settings?section=transfer', 'Import settings')
  await size(1700)
  await click('Export settings')
  await assertText('Include connection details')
  await screenshot('settings-transfer-export')
  await click('Cancel')
  await click('Import settings')
  await assertText('Review settings from the file')
  await screenshot('settings-transfer-review')
}
