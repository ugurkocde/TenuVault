// After npm run build: TENUVAULT_SMOKE_SECTION=reports node scripts/smoke.mjs
import { deepStrictEqual } from "node:assert"

const tenantId = "11111111-1111-1111-1111-111111111111"

// Runs in the outer renderer. Only the child running the built UI sees the fixture.
async function mount(plan, tenantId, route = "reports", language = "en") {
  const tenant = {
    id: 1, name: "Contoso Reports", domain: "reports.example.test", tags: [], status: "healthy",
    credentials: { tenantId, appId: "22222222-2222-2222-2222-222222222222", clientSecret: "fixture" },
    resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: "tvlocal-" + tenantId },
  }
  const storage = new Map([["tenuvault_tenants", JSON.stringify([tenant])], ["tenuvault_selected_tenant", "1"]])
  const backups = ["current", "baseline", "unowned"].map((id, i) => ({
    id, timestamp: "2026-11-0" + (3 - i) + "T00:00:00Z", owned: i !== 2, status: "Success",
    totalPolicies: 1, counts: { DeviceConfigurations: 1 }, scope: null, size: 100, duration: 1,
  }))
  const real = window.tenuvault
  const status = { ...await real.license.status(), tenants: [{ tenantId, plan, entitled: true, signedIn: true, activated: true }] }
  const frame = document.createElement("iframe")
  frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;z-index:9999"
  document.body.appendChild(frame)
  const doc = frame.contentDocument
  doc.open()
  doc.write('<html><head></head><body><div id="root"></div></body></html>')
  doc.close()
  const fixture = window.__reports = {
    link: route => [...doc.querySelectorAll("a")].find(a => a.getAttribute("href")?.split("?")[0] === "#/portal/" + route),
    frame, doc, loads: [], previews: [], saves: [], actions: [], rules: [], reads: [], cancelled: [],
    button: text => [...doc.querySelectorAll("button")].find(b => b.textContent.trim() === text),
    select: value => [...doc.querySelectorAll("select")].find(s => [...s.options].some(o => o.value === value)),
    change(input, value) {
      const win = frame.contentWindow
      const select = input.tagName === "SELECT"
      const prototype = select ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(input, value)
      input.dispatchEvent(new win.Event(select ? "change" : "input", { bubbles: true }))
    },
  }
  frame.contentWindow.location.hash = "#/portal/" + route
  frame.contentWindow.tenuvault = {
    ...real,
    preferences: { ...real.preferences, get: async () => ({ ...await real.preferences.get(), language }) },
    auth: { ...real.auth, onSignInRequired: () => () => {}, onAccountsChanged: () => () => {}, accounts: async () => [{ tenantId, name: "Alex" }] },
    storage: {
      getItemSync: key => storage.get(key) ?? null,
      setItem: async (key, value) => { storage.set(key, value) },
      removeItem: async key => { storage.delete(key) },
    },
    license: { ...real.license, status: async () => status, onChanged: () => () => {} },
    api: async request => ({
      status: 200, statusText: "OK", headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(request.path === "/api/list-backups" ? { backups } :
        request.path === "/api/reports" ? { reports: [], settings: { afterScheduledBackup: false, recipients: [] } } : { jobs: [] })),
    }),
    documentation: {
      onProgress: listener => {
        fixture.progress = listener
        return () => { fixture.progress = undefined }
      },
      collect: async (id, scope, job) => {
        fixture.loads.push([id, scope, job])
        if (fixture.pause) await new Promise(resolve => { fixture.resume = resolve })
        const sections = [
          ["intune", "Settings Catalog and endpoint security", ["Windows security baseline", "Limit access to removable drives"]],
          ["intune", "Administrative templates", ["Microsoft Edge defaults"]],
          ["intune", "Device compliance policies", ["Windows device compliance", "iOS compliance"]],
          ["entra", "Conditional Access", ["Require MFA for administrators", "LongName".repeat(26)]],
          ["entra", "Named locations", ["Head office"]],
          ["entra", "Directory role assignments", []],
          ["intune", "iOS app protection", ["Managed phones"]],
        ].map(([workload, label, rows], i) => ({
          workload, label, selectedFieldsOnly: i === 4, status: i === 5 ? "unavailable" : i === 6 ? "partial" : "complete",
          warnings: i === 5 ? ["Access denied by Microsoft Graph."] : i === 6 ? ["Some captured details were incomplete or unsupported."] : [],
          items: rows.map((name, j) => ({ index: 10 * i + j, name, settings: 6 + j, assignments: 2, omitted: i === 6 ? 1 : undefined })),
        }))
        return { handle: "live-" + plan, collectedAt: "2026-11-03T09:30:00Z", sections }
      },
      searchSettings: async (_handle, query) => query === "Sign-in frequency" ? [30] : [],
      savedFile: async (...args) => { fixture.actions.push(args); return "ok" },
      exportLive: async (...args) => { fixture.saves.push(args); return { saved: true } },
      preview: async (request, job) => {
        fixture.previews.push({ request, job })
        return {
          handle: "preview-" + plan, backupId: request.backupId, capturedAt: backups[0].timestamp,
          partial: true, warnings: ["Fixture coverage warning"],
          sections: [{ folder: "DeviceConfigurations", label: "Device configurations", status: "partial", count: 1, warnings: [] }],
        }
      },
      evidence: async (request, job) => {
        fixture.previews.push({ request, job })
        return {
          handle: "preview-evidence", backupId: "current", capturedAt: backups[0].timestamp,
          partial: true, warnings: ["Partial period", "The PDF cannot display the tenant name. The exact name is in coverage.json."],
          sections: [{ folder: "trail", label: "Audit trail", status: "partial", count: 17, warnings: [],
            observations: { count: 17, first: "2026-11-02T00:00:00Z", latest: "2026-11-03T00:00:00Z", ageHours: 48 } }],
        }
      },
      save: async (...args) => { fixture.saves.push(args); return { saved: true, digest: "a".repeat(64) } },
      cancel: async id => { fixture.cancelled.push(id) },
      schedule: async id => {
        fixture.reads.push(id)
        return { enabled: false, format: "pdf", cadence: "each", keep: 0 }
      },
      configure: async (id, rule) => {
        fixture.rules.push([id, rule])
        return { ...rule, destination: "/fixture/reports" }
      },
      retry: async () => ({
        ...fixture.rules[0][1], destination: "/fixture/reports",
        last: { at: backups[0].timestamp, outcome: "saved", message: "weekly-report.pdf" },
        warnings: ["Some backup history could not be read. Check access and retention before retrying."],
      }),
    },
  }
  document.querySelectorAll('link[rel="stylesheet"]').forEach(link => doc.head.appendChild(link.cloneNode()))
  const script = doc.createElement("script")
  script.type = "module"
  script.src = document.querySelector('script[type="module"]').src
  doc.head.appendChild(script)
}

export async function checkReports({ check, evaluate, waitForCondition, screenshot, assert }) {
  await check("Reports preload exposes documentation and reaches main", async () => {
    assert(await waitForCondition('document.body?.innerText.includes("Welcome to TenuVault")', 30000), "welcome missing")
    for (const method of ["collect", "searchSettings", "exportLive", "savedFile", "onProgress", "preview", "evidence", "evidenceBatch", "save", "cancel", "schedule", "configure", "retry"]) {
      assert(await evaluate(`typeof window.tenuvault.documentation?.${method} === "function"`), `missing documentation.${method}`)
    }
    await evaluate("window.tenuvault.documentation.cancel(crypto.randomUUID())")
  })

  const expression = code => `(f => ${code})(window.__reports)`
  const run = code => evaluate(expression(code))
  const expect = async (code, message) => assert(await waitForCondition(expression(code)), message)
  const finishTransitions = () => run('Promise.allSettled(f.doc.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished)).then(() => true)')
  const click = async label => {
    const button = `f.button(${JSON.stringify(label)})`
    await expect(`${button}?.disabled === false`, `${label} unavailable`)
    await run(`${button}.click()`)
  }
  const follow = async route => {
    const link = `f.link(${JSON.stringify(route)})`
    await expect(`!!${link} && !${link}.closest("[inert]")`, `missing link to ${route}`)
    await run(`${link}.click()`)
    await expect(`${link}?.getAttribute("aria-current") === "page"`, `${route} did not open`)
  }
  for (const plan of ["community", "pro", "msp"]) {
    await check(`Documentation hub on ${plan}`, async () => {
      await evaluate(`(${mount})(${JSON.stringify(plan)}, ${JSON.stringify(tenantId)})`)
      await expect('f.doc.querySelector("h1")?.textContent === "Reports"', "missing separate Reports screen")
      assert(!await run('!!f.link("documentation/export")'), "Reports still contains documentation tabs")
      await follow("documentation")
      await expect('!!f.button("Load configurations")', "live configuration selection missing")
      assert(await run('f.doc.querySelector("h1")?.textContent === "Documentation" && !f.select("current") && !f.link("documentation/compare")'), "historical controls on Documentation")
      assert(await run('f.link("documentation")?.textContent === "Documentation" && !f.link("reports")?.hasAttribute("aria-current")'), "sidebar destination or badge is incorrect")
      await screenshot("documentation-" + plan)
      if (plan === "community") await run("f.pause = true")
      await click("Load configurations")
      if (plan === "community") {
        await expect('!!f.resume && !!f.progress && !!f.doc.querySelector(".run-overlay [role=progressbar]")', "load overlay missing")
        await run('f.progress({ job: f.loads[0][2], workload: "intune", label: "Settings Catalog and endpoint security", completed: 1, total: 52, processed: 63, itemsTotal: 125 })')
        await expect('f.doc.body.innerText.includes("63 of 125 configurations")', "row progress missing")
        await finishTransitions()
        await screenshot("documentation-progress")
        await run('f.progress({ job: f.loads[0][2], workload: "entra", label: "Conditional Access policies", completed: 15, total: 30 })')
        await expect('f.doc.querySelector(".run-overlay [role=progressbar]")?.getAttribute("aria-valuenow") === "75"', "combined progress incorrect")
        await run('f.frame.style.width = "620px"')
        await expect('f.frame.contentWindow.innerWidth === 620 && f.button("Cancel").getBoundingClientRect().right <= 620', "cancel out of reach")
        await finishTransitions()
        await screenshot("documentation-progress-narrow")
        await run('f.frame.style.width = "100%"')
        await run('f.resume()')
      }
      await expect('!!f.button("Create PDF")', "PDF action missing")
      deepStrictEqual(await run("f.loads[0].slice(0,2)"), [tenantId, ["intune", "entra"]])
      await screenshot("documentation-picker-" + plan)
      const search = `f.doc.querySelector('fieldset input[type="search"]')`
      await run(`f.change(${search}, "Sign-in frequency")`)
      await expect('f.doc.body.innerText.includes("outside these results") && f.doc.body.innerText.includes("Matches a setting")', "hidden selections or setting matches missing")
      await click("Select only results")
      for (const [index, label, format] of [[0, "Create PDF", "pdf"], [1, "Create Word document", "docx"]]) {
        await click(label)
        await expect(`f.saves.length === ${index + 1} && f.doc.body.innerText.includes("Document saved.")`, `${format} was not saved`)
        deepStrictEqual(await run(`f.saves[${index}].slice(0,3)`), ["live-" + plan, [30], format])
        for (const [action, title] of [["open", "Open document"], ["reveal", "Show in folder"], ["send", "Send document"]]) {
          await click(title)
          deepStrictEqual(await run("f.actions.at(-1)"), ["live-" + plan, await run(`f.saves[${index}][3]`), action])
        }
      }
      if (plan === "community") {
        await screenshot("documentation-saved")
        await run('f.doc.documentElement.classList.add("dark")')
        await finishTransitions()
        await screenshot("documentation-saved-dark")
        await run('f.doc.documentElement.classList.remove("dark")')
      }
      assert(!await run("f.previews.length || f.reads.length"), "documentation touched backup reports")
      await run(`f.change(${search}, "LongName")`)
      await expect('f.doc.body.innerText.includes("LongName")', "search failed")
      for (const width of [840, 620]) {
        await run(`f.frame.style.width = "${width}px"`)
        await expect(`f.frame.contentWindow.innerWidth === ${width}`, "resize failed")
        assert(await run('f.doc.documentElement.scrollWidth <= f.frame.contentWindow.innerWidth && [f.button("Create PDF"),f.button("Create Word document"),f.button("Open document"),f.button("Send document")].every(b => b.getBoundingClientRect().right <= f.frame.contentWindow.innerWidth)'), "document actions overflow")
      }
      await screenshot("documentation-narrow-" + plan)
      await run('f.frame.style.width = "100%"')
      await follow("reports")
      await expect(`f.cancelled.includes("live-${plan}")`, "retained data not released")
      if (plan === "pro") {
        await follow("reports/compare")
        await expect('!!f.select("current")', "backup comparison missing")
        assert(!await run('!!f.select("unowned")'), "unowned backup offered")
        await run('f.change(f.select("current"), "current")')
        const baseline = `f.doc.querySelector('select:has(option[value="baseline"]):not(:has(option[value="current"]))')`
        await expect(`!!${baseline}`, "baseline missing")
        await run(`f.change(${baseline}, "baseline")`)
        await click("Preview")
        await expect('f.doc.body.innerText.includes("Fixture coverage warning")', "partial warning missing")
        deepStrictEqual(await run("f.previews[0].request"), { tenantId, backupId: "current", compareTo: "baseline" })
        assert(await run('f.button("Save PDF")?.disabled'), "partial export allowed without consent")
        await click("Close")
        await expect('f.cancelled.includes("preview-pro")', "comparison preview not released")
        await follow("reports/schedule")
        await click("Set up scheduled reports")
        assert(await run('f.button("Choose folder and enable")?.disabled'), "retention not required")
        await run('f.change(f.select("weekly"), "weekly")')
        await run('f.change(f.doc.querySelector("fieldset input[type=number]"), "7")')
        await click("Choose folder and enable")
        await expect('f.doc.body.innerText.includes("/fixture/reports")', "schedule confirmation missing")
        deepStrictEqual(await run("f.rules"), [[tenantId, { enabled: true, format: "pdf", cadence: "weekly", keep: 7 }]])
        await click("Retry")
        await expect('f.doc.body.innerText.includes("weekly-report.pdf") && f.doc.body.innerText.includes("Some backup history could not be read.")', "schedule warning replaced the last save")
      }
    })
    await evaluate("window.__reports?.frame.remove(); delete window.__reports")
  }
  await check("Reports Enterprise period evidence from the former Documentation URL", async () => {
    await evaluate(`(${mount})("msp", ${JSON.stringify(tenantId)}, "documentation/evidence")`)
    await expect('f.doc.querySelectorAll("input[type=date]").length === 2', "evidence date range missing")
    assert(await run('f.link("reports/evidence")?.getAttribute("aria-current") === "page" && f.link("reports")?.getAttribute("aria-current") === "page"'), "legacy link did not open the evidence tab")
    await run('f.change(f.doc.querySelectorAll("input[type=date]")[0], "2026-11-01")')
    await run('f.change(f.doc.querySelectorAll("input[type=date]")[1], "2026-11-04")')
    await click("Preview")
    await expect('f.doc.body.innerText.includes("Latest observation 48 h")', "evidence dates missing")
    assert(await run('f.doc.body.innerText.includes("The exact name is in coverage.json.")'), "tenant name disclosure missing")
    deepStrictEqual(await run("f.previews[0].request"), {
      tenantId, start: "2026-11-01", end: "2026-11-04", includeActors: false, frameworks: ["iso-27001", "soc2"],
    })
    assert(await run('f.button("Save ZIP")?.disabled'), "ZIP allowed without consent")
    await run('f.button("Save ZIP").closest("section").querySelector("input[type=checkbox]").click()')
    await click("Save ZIP")
    await expect('f.doc.body.innerText.includes("Manifest SHA-256 · " + "a".repeat(64))', "independent digest missing")
    deepStrictEqual(await run("f.saves"), [["preview-evidence", "zip", true]])
  })
  await evaluate("window.__reports?.frame.remove(); delete window.__reports")
  await check("Documentation labels and coverage in all translated languages", async () => {
    const previous = await evaluate('localStorage.getItem("tenuvault.language")')
    try {
      for (const [locale, load, protection] of [
        ["de", "Konfigurationen laden", "App-Schutz für iOS"],
        ["es", "Cargar configuraciones", "Protección de aplicaciones para iOS"],
        ["fr", "Charger les configurations", "Protection des applications iOS"],
        ["nl", "Configuraties laden", "App-beveiliging voor iOS"],
        ["tr", "Yapılandırmaları yükle", "iOS uygulama koruması"],
      ]) {
        await evaluate(`localStorage.setItem("tenuvault.language", "${locale}")`)
        await evaluate(`(${mount})("community", ${JSON.stringify(tenantId)}, "documentation", "${locale}")`)
        if (locale === "tr") await run("f.pause = true")
        await click(load)
        if (locale === "tr") {
          await expect("!!f.resume && !!f.progress", "missing Turkish progress listener")
          await run('f.progress({ job: f.loads[0][2], workload: "intune", label: "Settings Catalog and endpoint security", completed: 1, total: 52, processed: 63, itemsTotal: 125 })')
          await expect('f.doc.querySelector(".run-overlay [role=progressbar]")?.getAttribute("aria-valuetext")?.endsWith("125 yapılandırmadan 63 tanesi")', "Turkish progress described a selection")
          await run("f.resume()")
        }
        await expect(`f.doc.body.innerText.includes(${JSON.stringify(protection)})`, "wrong iOS app protection label for " + locale)
        await run(`f.change(f.doc.querySelector('fieldset input[type="search"]'), ${JSON.stringify(protection)})`)
        await expect('f.doc.body.innerText.includes("Managed phones") && f.doc.body.innerText.includes("· 1")', "missing coverage for " + locale)
        assert(!await run('f.doc.body.innerText.includes("Top-level properties omitted")'), "untranslated omission for " + locale)
        await evaluate("window.__reports.frame.remove(); delete window.__reports")
      }
    } finally {
      await evaluate(previous == null ? 'localStorage.removeItem("tenuvault.language")' : `localStorage.setItem("tenuvault.language", ${JSON.stringify(previous)})`)
    }
  })
}
