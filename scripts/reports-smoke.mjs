// After npm run build: TENUVAULT_SMOKE_SECTION=reports node scripts/smoke.mjs
import { deepStrictEqual } from "node:assert"

const tenantId = "11111111-1111-1111-1111-111111111111"

// Runs in the outer renderer. Only the child running the built UI sees the fixture.
async function mount(plan, tenantId) {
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
    frame, doc, previews: [], saves: [], rules: [], reads: [], cancelled: [],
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
  frame.contentWindow.location.hash = plan === "msp" ? "#/portal/reports/evidence" : "#/portal/reports"
  frame.contentWindow.tenuvault = {
    ...real,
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
    for (const method of ["preview", "evidence", "evidenceBatch", "save", "cancel", "schedule", "configure", "retry"]) {
      assert(await evaluate(`typeof window.tenuvault.documentation?.${method} === "function"`), `missing documentation.${method}`)
    }
    await evaluate("window.tenuvault.documentation.cancel(crypto.randomUUID())")
  })

  const expression = code => `(f => ${code})(window.__reports)`
  const run = code => evaluate(expression(code))
  const expect = async (code, message) => assert(await waitForCondition(expression(code)), message)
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
  for (const plan of ["community", "pro"]) {
    await check(`Documentation hub on ${plan}`, async () => {
      await evaluate(`(${mount})(${JSON.stringify(plan)}, ${JSON.stringify(tenantId)})`)
      await expect('f.doc.querySelector("h1")?.textContent === "Reports"', "missing separate Reports screen")
      assert(!await run('!!f.link("documentation/export")'), "Reports still contains documentation tabs")
      await follow("documentation")
      await expect('!!f.select("current")', "documentation backup picker missing")
      assert(await run('f.doc.querySelector("h1")?.textContent === "Documentation" && f.link("documentation/export")?.getAttribute("aria-current") === "page"'), "hub did not open on Export")
      assert(await run('f.link("documentation")?.textContent === "Documentation" && !f.link("reports")?.hasAttribute("aria-current")'), "sidebar destination or badge is incorrect")
      await screenshot("documentation-" + plan)
      assert(!await run('!!f.select("unowned")'), "unowned backup offered")
      assert(await run('f.button("Preview")?.disabled'), "preview enabled without a source")
      await run('f.change(f.select("current"), "current")')
      const baseline = `f.doc.querySelector('select:has(option[value="baseline"]):not(:has(option[value="current"]))')`
      if (plan === "community") {
        assert(await run('f.button("Preview") && f.doc.querySelectorAll("select").length === 2 && !f.reads.length && !f.button("Set up scheduled reports")'), "Community exposed paid controls")
      } else {
        await expect('f.link("documentation/compare")?.getAttribute("href").includes("backup=current")', "source backup not linked")
        await follow("documentation/compare")
        await expect(`!!${baseline}`, "baseline missing")
        assert(await run('f.select("current").value === "current" && f.button("Preview")?.disabled'), "comparison needs two backups")
        await run(`f.change(${baseline}, "baseline")`)
      }
      await click("Preview")
      await expect('f.doc.body.innerText.includes("Fixture coverage warning")', "partial warning missing")
      const previews = await run("f.previews")
      assert(previews.length === 1 && previews[0].job, "expected one preview job")
      deepStrictEqual(previews[0].request, { tenantId, backupId: "current", ...(plan === "pro" ? { compareTo: "baseline" } : {}) })
      assert(await run('f.button("Save PDF")?.disabled && !f.saves.length'), "partial export allowed without consent")
      await run('f.button("Save PDF").scrollIntoView({ block: "center" })')
      await screenshot("reports-" + plan)
      if (plan === "community") {
        await run('f.button("Save PDF").closest("section").querySelector("input[type=checkbox]").click()')
        await click("Save PDF")
        await expect('f.doc.body.innerText.includes("SHA-256 · " + "a".repeat(64)) && !f.button("Save PDF")', "save result missing")
        deepStrictEqual(await run("f.saves"), [["preview-community", "pdf", true]])
      } else {
        await click("Close")
        await expect('f.cancelled.includes("preview-pro")', "comparison preview not released")
        await follow("documentation/schedule")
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
  await check("Documentation Enterprise period evidence from the former Reports URL", async () => {
    await evaluate(`(${mount})("msp", ${JSON.stringify(tenantId)})`)
    await expect('f.doc.querySelectorAll("input[type=date]").length === 2', "evidence date range missing")
    assert(await run('f.link("documentation/evidence")?.getAttribute("aria-current") === "page" && f.link("documentation")?.getAttribute("aria-current") === "page"'), "legacy link did not open the evidence tab")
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
}
