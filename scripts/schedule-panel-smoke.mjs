/** Exercise the built schedule editor with controlled license and runner responses. */
export async function checkSchedulePanel({ check, evaluate, waitForCondition, waitForTrialHealth, screenshot, assert }) {
  const tenantId = "11111111-1111-1111-1111-111111111111"
  const weeklyNote = "A weekly schedule can leave up to six days of changes unprotected. Daily backups are included in Pro."
  const doc = "window.__scheduleFrame.contentDocument"
  const body = `${doc}.body`
  // The Schedule tab has a Save button per card (storage dialog, "What to back up", the schedule
  // itself); pick the one inside the Automatic backups card, not the first on the page.
  const save = `[...${body}.querySelectorAll("button")].find(button => button.textContent.trim() === "Save" && button.closest("div.rounded-3xl")?.querySelector("h2")?.textContent === "3 · Automatic backups")`
  const dailyButton = `${doc}.getElementById('schedule-frequency-daily')`
  const weeklyButton = `${doc}.getElementById('schedule-frequency-weekly')`
  const day = name => `${doc}.querySelector('#schedule-weekdays-label + div button[aria-label="${name}"]')`
  const upgradeNote = "Daily and flexible backup schedules: included in TenuVault Pro and Enterprise."
  const automatic = `[...${body}.querySelectorAll("label")].find(label => label.textContent.includes("automatically"))?.querySelector('input[type="checkbox"]')`

  async function open(current = null, active = false) {
    await waitForTrialHealth()
    await evaluate(`(async () => {
      const status = window.__smokeTrialStatus
      window.__scheduleFixture = { calls: [], links: [], status: { ...status, tenants: [] } }
      const frame = document.createElement("iframe")
      frame.style.cssText = "position: fixed; inset: 0; width: 100%; height: 100%; border: 0; z-index: 9999;"
      document.body.appendChild(frame)
      window.__scheduleFrame = frame
      frame.contentDocument.open()
      frame.contentDocument.write('<html><head></head><body><div id="root"></div></body></html>')
      frame.contentDocument.close()
      frame.contentWindow.location.hash = "#/portal/backup?tab=schedule"
      frame.contentWindow.tenuvault = {
        ...window.tenuvault,
        backups: {
          ...window.tenuvault.backups,
          copies: async (id, action) => {
            const fixture = window.__scheduleFixture
            if (!fixture.copies) return window.tenuvault.backups.copies(id, action)
            if (action.action === "folder") {
              const added = { kind: "folder", root: "/backup-" + fixture.copies.length }
              fixture.copies.push({ destinationId: added.root, location: added, pending: 0, failed: 0 })
            }
            if (action.action === "disable") fixture.copies = fixture.copies.filter(item => item.destinationId !== action.destinationId)
            return { destinations: [...fixture.copies], pending: 0, failed: 0 }
          },
        },
        license: {
          ...window.tenuvault.license,
          status: () => Promise.resolve(window.__scheduleFixture.status),
          open: (target, options) => { window.__scheduleFixture.links.push({ target, ...options }); return Promise.resolve() },
          onChanged: listener => {
            window.__scheduleFixture.planChanged = listener
            return () => { window.__scheduleFixture.planChanged = null }
          },
        },
        auth: {
          ...window.tenuvault.auth,
          signIn: () => window.tenuvault.license.checkNewTenant("44444444-4444-4444-4444-444444444444"),
        },
        schedules: {
          ...window.tenuvault.schedules,
          list: () => Promise.resolve(${JSON.stringify(current ? [current] : [])}),
          onChanged: listener => {
            window.__scheduleFixture.scheduleChanged = listener
            return () => { window.__scheduleFixture.scheduleChanged = null }
          },
          set: async input => {
            window.__scheduleFixture.calls.push(input)
            const schedules = await window.tenuvault.schedules.set(input)
            if (!schedules.planError) window.__scheduleFixture.scheduleChanged(schedules)
            return schedules
          },
        },
        backgroundLaunch: {
          ...window.tenuvault.backgroundLaunch,
          status: async () => ({ supported: true, active: ${active} }),
        },
      }
      document.querySelectorAll('link[rel="stylesheet"]').forEach(link => frame.contentDocument.head.appendChild(link.cloneNode()))
      const style = frame.contentDocument.createElement("style")
      style.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; }"
      frame.contentDocument.head.appendChild(style)
      const script = frame.contentDocument.createElement("script")
      script.type = "module"
      script.src = document.querySelector('script[type="module"]').src
      frame.contentDocument.head.appendChild(script)
    })()`)
    assert(await waitForCondition(`${body}.innerText.includes("Back up Contoso 1 automatically")`), "schedule fixture did not open")
  }

  async function community() {
    await evaluate(`window.__scheduleFixture.planChanged({ ...window.__scheduleFixture.status, tenants: [{ tenantId: ${JSON.stringify(tenantId)}, plan: "community", entitled: true }] })`)
    assert(await waitForCondition(`!${body}.innerText.includes("Checking plan") && !${body}.innerText.includes("Plan not verified")`), "known plan still shows an unavailable plan message")
  }

  async function setValue(id, value) {
    await evaluate(`(() => {
      const input = ${doc}.getElementById(${JSON.stringify(id)})
      const win = window.__scheduleFrame.contentWindow
      const prototype = input.tagName === "SELECT" ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new win.Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }))
    })()`)
  }

  async function close() {
    await evaluate(`window.__scheduleFrame?.remove(); delete window.__scheduleFrame; delete window.__scheduleFixture; document.querySelector('main button')?.focus()`)
    await evaluate(`window.tenuvault.schedules.remove(${JSON.stringify(tenantId)})`)
  }

  await check("Pro can choose an encrypted S3 destination or explicitly opt into readable JSON", async () => {
    try {
      await open()
      await evaluate(`(() => {
        const fixture = window.__scheduleFixture
        fixture.status = { ...fixture.status, hasKey: true, keyState: "active", plan: "pro", tenantLimit: 1,
          tenants: [{ tenantId: ${JSON.stringify(tenantId)}, plan: "pro", entitled: true, activated: true, source: "key" }] }
        fixture.planChanged(fixture.status)
        window.__scheduleFrame.contentWindow.location.hash = "#/portal/settings?section=storage&tenant=" + ${JSON.stringify(tenantId)} + "#secondary-copies"
      })()`)
      const s3 = `[...${doc}.querySelectorAll('#secondary-copies button')].find(b => b.innerText.trim() === 'Amazon S3')`
      assert(await waitForCondition(`!!${s3}`), "Pro is missing S3 setup")
      await evaluate(`${s3}.click()`)
      const format = `${doc}.querySelector('#secondary-copies form select')`
      assert(await waitForCondition(`${format}?.value === "encrypted"`), "new S3 destination was not encrypted by default")
      assert(await evaluate(`${body}.innerText.includes("AWS account ID") && ${body}.innerText.includes("Review S3 destination")`), "S3 configuration missing")
      await evaluate(`(() => {
        const select = ${format}
        select.value = 'json'
        select.dispatchEvent(new window.__scheduleFrame.contentWindow.Event('change', { bubbles: true }))
      })()`)
      assert(await waitForCondition(`${body}.innerText.includes("can see sensitive settings")`), "readable JSON warning missing")
      await evaluate(`window.__scheduleFixture.copies = [{ destinationId: "s3", location: {kind:"s3",bucket:"example",prefix:"test"}, pending:0, failed:0 }]`)
      const addFolder = `[...${doc}.querySelectorAll('#secondary-copies button')].find(b => b.innerText.trim() === 'Choose folder or network share')`
      await evaluate(`${addFolder}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes("/backup-1") && !!${addFolder} && !${s3}`), "second folder was not offered alongside S3")
      await evaluate(`${addFolder}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes("/backup-2") && !${addFolder} && !${s3}`), "folder limit or delivery list is incorrect")
      await evaluate(`[...${doc}.querySelectorAll('#secondary-copies button')].filter(b => b.innerText.trim() === "Stop copies")[1].click()`)
      assert(await waitForCondition(`!${body}.innerText.includes("/backup-1") && ${body}.innerText.includes("/backup-2") && ${body}.innerText.includes("s3://example/test") && !!${addFolder}`), "stopping one folder changed another destination")
    } finally { await close() }
  })

  await check("schedule drafts hide Daily until the plan is known and validate time before IPC", async () => {
    try {
      await open()
      await evaluate(`${automatic}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes("Checking plan")`), "unknown plan message missing")
      assert(await evaluate(`!${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "unknown plan shows the weekly consequence")
      assert(await evaluate(`!${dailyButton}`), "Daily offered before plan is known")
      await evaluate(`${day("Tuesday")}.click()`)
      await evaluate(`${day("Sunday")}.click()`)
      for (const value of ["", "25:00"]) {
        const beforeToast = await evaluate(`${body}.querySelector('[role="status"].pointer-events-none')?.textContent ?? ''`)
        await setValue("schedule-time", value)
        await evaluate(`${save}.click()`)
        assert(await waitForCondition(`${doc}.getElementById('schedule-validation')?.textContent === 'Choose a time such as 02:00.'`), "inline time error missing")
        assert(await evaluate(`(() => {
          const input = ${doc}.getElementById('schedule-time')
          return input.getAttribute('aria-invalid') === 'true' && ${doc}.getElementById('schedule-validation').getAttribute('role') === 'alert'
        })()`), "time error attributes missing")
        assert(await evaluate(`${weeklyButton}.getAttribute('aria-checked') === 'true' && ${day('Tuesday')}.getAttribute('aria-pressed') === 'true'`), "validation changed recurrence or weekday")
        assert(await evaluate(`window.__scheduleFixture.calls.length === 0`), "invalid time reached IPC")
        const afterToast = await evaluate(`${body}.querySelector('[role="status"].pointer-events-none')?.textContent ?? ''`)
        assert(afterToast === beforeToast, `invalid time produced a toast: ${afterToast}`)
      }
      await screenshot("09a-schedule-time-validation")
      await evaluate(`window.__scheduleFixture.status = {
        ...window.__scheduleFixture.status, hasKey: true, plan: "msp", tenantLimit: 5,
        tenants: [{ tenantId: ${JSON.stringify(tenantId)}, entitled: false, plan: null, message: "This license already covers its maximum number of tenants." }],
      }`)
      for (let response = 0; response < 2; response++) {
        await evaluate(`window.__scheduleFixture.planChanged({ ...window.__scheduleFixture.status })`)
        assert(await waitForCondition(`${body}.innerText.includes("Plan not verified") && !${body}.innerText.includes("Checking plan")`), "loaded Enterprise denial still shows Checking plan")
        assert(await evaluate(`${body}.innerText.includes("Automatic backups need an active license.")`), "loaded Enterprise denial lost the coverage warning")
        assert(await evaluate(`!${dailyButton}`), "uncovered Enterprise tenant offers Daily")
      }
      await community()
      assert(await evaluate(`${dailyButton}?.disabled === false`), "Community cannot explore Daily")
      assert(await evaluate(`${dailyButton}.textContent.includes('Pro')`), "Community daily explanation missing")
      assert(await waitForCondition(`${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "enabled Community weekly schedule consequence missing")
      assert(await evaluate(`(() => {
        const line = [...${body}.querySelectorAll('p')].find(element => element.textContent === ${JSON.stringify(weeklyNote)})
        return line?.className === 'text-sm text-gray-500' && ![...line.parentElement.querySelectorAll('button')].some(button => button.textContent.includes('See plans'))
      })()`), "weekly consequence is not a plain muted line")
      assert(await evaluate(`!${body}.innerText.includes(${JSON.stringify(upgradeNote)})`), "weekly selection shows the daily upgrade note")
      await evaluate(`${automatic}.click()`)
      assert(await waitForCondition(`!${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "disabled weekly draft shows the consequence")
      await evaluate(`${automatic}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "enabled weekly draft lost the consequence")
      await setValue("schedule-time", "07:45")
      assert(await waitForCondition(`!${doc}.getElementById('schedule-validation') && !${doc}.getElementById('schedule-time').hasAttribute('aria-invalid') && !${doc}.getElementById('schedule-time').hasAttribute('aria-describedby')`), "corrected time kept its error")
      await evaluate(`${save}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes('Schedule saved')`), "enabled schedule success message missing")
      assert(await evaluate(`window.__scheduleFixture.calls.length === 1 && window.__scheduleFixture.calls[0].weekday === 2`), "valid draft was not saved")
      assert(await waitForCondition(`${body}.innerText.includes('Runs while TenuVault is running. Manage background backups in Settings.')`), "missing runner note absent from saved summary")
      assert(await evaluate(`${doc}.getElementById('schedule-weekdays-label').textContent.startsWith('Days') && ${doc}.querySelector('label[for="schedule-time"]').textContent === 'Times'`), "block field labels missing")
      for (const plan of ['pro', 'msp']) {
        await evaluate(`window.__scheduleFixture.planChanged({ ...window.__scheduleFixture.status, tenants: [{ tenantId: ${JSON.stringify(tenantId)}, plan: ${JSON.stringify(plan)}, entitled: true }] })`)
        assert(await waitForCondition(`!${dailyButton}.disabled`), `${plan} plan did not load`)
        assert(await evaluate(`!${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), `${plan} shows the weekly consequence`)
      }
      await community()
      assert(await waitForCondition(`${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "saved enabled weekly schedule lost the consequence")
      await evaluate(`${automatic}.click()`)
      assert(await waitForCondition(`!${doc}.getElementById('schedule-frequency')`), "weekly draft did not pause")
      assert(await evaluate(`${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "saved enabled weekly schedule lost the consequence before pausing was saved")
      await evaluate(`${save}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes('Automatic backups paused') && !${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "paused saved weekly schedule shows the consequence")
      const link = `[...${body}.querySelectorAll('a')].find(element => element.textContent === 'Settings > Background backups')`
      assert(await evaluate(`${link}?.getAttribute('href') === '#/portal/settings?section=background'`), "Settings link missing")
      await evaluate(`${link}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes('Background backups') && Boolean(${doc}.getElementById('settings-background'))`), "Settings link did not open the background section page")
    } finally {
      await close()
    }
  })

  await check("Community can pause an existing daily schedule with its saved summary intact", async () => {
    const originalCommunityTenant = (await waitForTrialHealth()).communityTenantId
    try {
      if (originalCommunityTenant) await evaluate(`window.tenuvault.license.releaseTenant(${JSON.stringify(originalCommunityTenant)})`)
      const schedules = await evaluate(`window.tenuvault.schedules.set({ tenantId: ${JSON.stringify(tenantId)}, enabled: true, frequency: 'daily', time: '07:45' })`)
      assert(Array.isArray(schedules), "could not seed the saved daily schedule before assigning Community")
      const current = schedules.find(schedule => schedule.tenantId === tenantId)
      assert(current, "saved daily schedule fixture is missing")
      await open(current, true)
      assert(await waitForCondition(`${body}.innerText.includes('Checking plan')`), "saved daily schedule lacks unknown plan state")
      assert(await evaluate(`${dailyButton}.getAttribute('aria-checked') === 'true'`), "existing Daily schedule was hidden while checking the plan")
      let status = await evaluate(`window.tenuvault.license.retry(${JSON.stringify(tenantId)})`)
      if (status.communityChoiceTenantIds?.includes(tenantId)) status = await evaluate(`window.tenuvault.license.chooseCommunity(${JSON.stringify(tenantId)})`)
      assert(status.communityTenantId === tenantId, "main-process Community seat does not belong to the schedule fixture")
      await community()
      await evaluate(`window.__scheduleFixture.scheduleChanged([${JSON.stringify({ ...current, fallbackWeekday: 1 })}])`)
      assert(await waitForCondition(`${body}.innerText.includes('Runs weekly on Monday at 07:45 on Community. Your saved schedule returns with Pro.')`), "fallback explanation is missing")
      assert(await evaluate(`${dailyButton}?.disabled === false`), "downgraded daily option cannot be explored")
      assert(await evaluate(`${body}.innerText.includes('Runs on this computer, also when TenuVault is closed.')`), "active closed-app backup status is missing")
      assert(await evaluate(`${weeklyButton}.getAttribute("aria-checked") === "true" && ${save}.disabled`), "weekly fallback is not the unchanged selection")
      await evaluate(`${automatic}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes('at 07:45') && !${doc}.getElementById('schedule-time')`), "pausing hid the saved recurrence summary")
      await evaluate(`${save}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes('Automatic backups paused')`), "pause success message missing")
      const saved = await evaluate(`window.tenuvault.schedules.list()`)
      assert(saved.some(schedule => schedule.tenantId === tenantId && !schedule.enabled && schedule.frequency === 'daily' && schedule.time === '07:45'), "pausing changed the stored daily schedule")
      const resumed = await evaluate(`window.tenuvault.schedules.set({ tenantId: ${JSON.stringify(tenantId)}, enabled: true, frequency: 'daily', time: '07:45' })`)
      assert(!resumed.planError && resumed.some(schedule => schedule.tenantId === tenantId && schedule.enabled && schedule.frequency === 'daily'), "Community could not resume its saved daily schedule")
      await evaluate(`window.tenuvault.schedules.set({ tenantId: ${JSON.stringify(tenantId)}, enabled: false, frequency: 'daily', time: '07:45' })`)
      assert(await evaluate(`${body}.innerText.includes('Daily at 07:45')`), "paused recurrence summary missing")
      assert(await evaluate(`!${body}.innerText.includes(${JSON.stringify(weeklyNote)})`), "paused daily schedule shows the weekly note")
      assert(await evaluate(`!${body}.innerText.includes('Runs while TenuVault is running. Manage background backups in Settings.')`), "installed runner shows the missing runner note")
      await screenshot("09b-schedule-daily-paused")
      await evaluate(`${automatic}.click()`)
      await evaluate(`${save}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes('Schedule saved')`), "resume success message missing")
      const resumedFromEditor = await evaluate(`window.tenuvault.schedules.list()`)
      assert(resumedFromEditor.some(schedule => schedule.tenantId === tenantId && schedule.enabled && schedule.frequency === 'daily' && schedule.time === '07:45'), "the editor did not resume the saved daily schedule")
      await evaluate(`${dailyButton}.click()`)
      await setValue("schedule-time", "08:00")
      await evaluate(`${save}.click()`)
      assert(await waitForCondition(`${body}.innerText.includes(${JSON.stringify(upgradeNote)})`), "changed daily schedule did not show the plan explanation")
      assert(await evaluate(`!${body}.querySelector('[role="dialog"]')`), "inline plan note opened a second dialog")
      await evaluate(`window.__scheduleFixture.planChanged({ ...window.__scheduleFixture.status, tenants: [{ tenantId: ${JSON.stringify(tenantId)}, plan: 'pro', entitled: true }] })`)
      assert(await waitForCondition(`!${dailyButton}.disabled`), "Pro fixture was not applied")
      await evaluate(`window.tenuvault.schedules.set({ tenantId: ${JSON.stringify(tenantId)}, enabled: true, frequency: 'weekly', weekday: 1, time: '07:45' })`)
      await setValue("schedule-time", "09:00")
      await evaluate(`${save}.click()`)
      assert(await waitForCondition(`${body}.querySelector('[role="dialog"]')?.innerText.includes('Included in TenuVault Pro and Enterprise')`), "schedule refusal did not open the plan dialog")
      assert(await evaluate(`[...${body}.querySelectorAll('[role="dialog"] button')].some(button => button.textContent.trim() === 'Buy Pro')`), "plan dialog does not offer Buy Pro")
      assert(await evaluate(`!${body}.querySelector('[role="dialog"] input[type="email"]') && ![...${body}.querySelectorAll('[role="dialog"] a, [role="dialog"] button')].some(item => ['Start free trial', 'Start 30 day free trial'].includes(item.textContent.trim()))`), "plan dialog offers emailed trials")
      assert(await evaluate(`![...${body}.querySelectorAll('[role="dialog"] button')].some(button => button.textContent.trim() === 'See plans')`), "plan dialog offers plans instead of checkout")
      await screenshot("09c-schedule-plan-dialog")
      await evaluate(`[...${body}.querySelectorAll('[role="dialog"] button')].find(button => button.textContent.trim() === 'Close').click()`)
      const openSecondTenantDialog = async () => {
        await evaluate(`window.__scheduleFrame.contentWindow.location.hash = '#/portal/onboarding'`)
        const ownApp = `${doc}.querySelector('[data-sign-in-method="ownApp"]')`
        const manual = `[...${body}.querySelectorAll('button')].find(button => button.textContent.trim() === 'I already have an app registration')`
        const tenantField = `${doc}.getElementById('tenant')`
        assert(await waitForCondition(`Boolean(${ownApp} || ${manual} || ${tenantField})`), "onboarding fixture did not open")
        await evaluate(`${ownApp}?.click()`)
        assert(await waitForCondition(`Boolean(${manual} || ${tenantField})`), "own app setup did not open")
        await evaluate(`${manual}?.click()`)
        assert(await waitForCondition(`Boolean(${tenantField})`), "own app sign-in inputs did not open")
        await setValue("tenant", "44444444-4444-4444-4444-444444444444")
        await setValue("clientId", "22222222-2222-2222-2222-222222222222")
        await evaluate(`[...${body}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Sign in with Microsoft').click()`)
        assert(await waitForCondition(`${body}.querySelector('[role="dialog"]')?.innerText.includes('Community covers one tenant, and it is used for Contoso 1.')`), "Community dialog did not resolve the existing tenant name")
      }
      await openSecondTenantDialog()
      await screenshot("09d-community-tenant-dialog")
      const linksBefore = await evaluate(`window.__scheduleFixture.links.length`)
      assert(await evaluate(`![...${body}.querySelectorAll('[role="dialog"] a')].some(link => link.textContent.trim() === 'Start 30 day free trial')`), "second tenant dialog offers an emailed trial")
      await evaluate(`[...${body}.querySelectorAll('[role="dialog"] button')].find(button => button.textContent.trim() === 'Buy Pro').click()`)
      assert(await waitForCondition(`window.__scheduleFixture.links.length === ${linksBefore + 1}`), "second tenant Buy Pro did not open the checkout")
      assert(await evaluate(`window.__scheduleFixture.links.at(-1).target === 'checkout' && window.__scheduleFixture.links.at(-1).source === 'second-tenant'`), "second tenant Buy Pro used the wrong destination or source")
      await evaluate(`[...${body}.querySelectorAll('[role="dialog"] button')].find(button => button.textContent.trim() === 'Not now').click()`)
      await openSecondTenantDialog()
      await evaluate(`[...${body}.querySelectorAll('[role="dialog"] button')].find(button => button.textContent.trim() === 'Add a license key').click()`)
      assert(await waitForCondition(`${body}.innerText.includes('License key') && !${body}.querySelector('[role="dialog"]')`), "Add a license key did not open the License page")

    } finally {
      await close()
      await evaluate(`window.tenuvault.license.releaseTenant(${JSON.stringify(tenantId)})`)
      if (originalCommunityTenant) {
        let restored = await evaluate(`window.tenuvault.license.retry(${JSON.stringify(originalCommunityTenant)})`)
        const choices = restored.communityChoiceTenantIds ?? []
        const selected = originalCommunityTenant
        if (restored.communityTenantId !== selected) {
          assert(choices.includes(selected), "Original Community tenant is not eligible. Refusing to move the Community seat.")
          restored = await evaluate(`window.tenuvault.license.chooseCommunity(${JSON.stringify(selected)})`)
        }
        assert(restored.communityTenantId === selected, "Community coverage was not restored after the fixture")
      } else {
        assert((await evaluate(`window.tenuvault.license.status()`)).communityTenantId === null, "The fixture left a Community seat claimed on an originally unclaimed install")
      }
    }
  })
}
