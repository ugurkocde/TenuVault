import { runInNewContext } from "node:vm"
import { afterEach, expect, it, vi } from "vitest"
import { common, onboarding } from "../../src/renderer/locales/en.json"

// Evaluate the same DOM expressions as the installed app's DevTools session.
const evaluate = async (expression: string): Promise<unknown> => runInNewContext(expression, { document })
const waitFor = async (expression: string) => Boolean(await evaluate(expression))
const drive = async (app: { evaluate: typeof evaluate; waitFor: typeof waitFor; click: (label: string) => void }) => {
  const { firstBackup } = await import("../../scripts/app-sign-in-e2e/first-backup.mjs" as string)
  await firstBackup(app)
}

afterEach(() => { document.body.replaceChildren() })

function storage() {
  document.body.innerHTML = `<h2 id="setup-step-2">Storage</h2>
    <button aria-pressed="true">Your Azure storage account</button>
    <button aria-pressed="false"><span>${onboarding.thisDeviceEncrypted}</span><span>${onboarding.keepBackupsOnThisComputer}</span></button>
    <button>${onboarding.startFirstBackup}</button>`
  const local = document.querySelector<HTMLButtonElement>('[aria-pressed="false"]')!
  local.onclick = () => {
    document.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false")
    local.setAttribute("aria-pressed", "true")
  }
  return local
}

it.each(["manual", "automatic", "between poll and click"])("requires local storage and accepts backup warnings after %s advance", async mode => {
  let local: HTMLButtonElement
  const advance = () => { local = storage() }
  if (mode === "automatic") advance()
  else {
    document.body.innerHTML = '<section aria-labelledby="setup-step-4"><button>Continue with Intune</button></section>'
    document.querySelector("button")!.onclick = advance
  }
  const click = vi.fn((label: string) => {
    expect(label).toBe(onboarding.startFirstBackup)
    expect(local.getAttribute("aria-pressed")).toBe("true")
    document.body.innerHTML = `<h2 id="setup-step-3">${common.yourFirstBackupIsDone}</h2>
      <p role="alert">One item was skipped.</p><button>${common.tryAgain}</button><button>${onboarding.goToDashboard}</button>`
  })
  const poll = vi.fn(waitFor)
  if (mode === "between poll and click") poll.mockImplementationOnce(async expression => {
    const found = await waitFor(expression)
    advance()
    return found
  })
  await drive({ evaluate, waitFor: poll, click })
  expect(click).toHaveBeenCalledOnce()
})

it("does not start a backup while Azure remains selected", async () => {
  storage().onclick = null
  const click = vi.fn()
  await expect(drive({ evaluate, waitFor, click })).rejects.toThrow("Local storage did not become ready")
  expect(click).not.toHaveBeenCalled()
})

it.each([
  [1, "", "returned to sign-in"],
  [2, onboarding.startFirstBackup, "saving the tenant"],
  [3, onboarding.runFirstBackup, "could not start"],
  [3, common.tryAgain, "ended without success"],
] as const)("fails safely at step %s with button '%s'", async (step, button, diagnostic) => {
  storage()
  const click = () => {
    document.body.innerHTML = `<h2 id="setup-step-${step}"></h2><p role="alert">sensitive details</p><button>${button}</button>`
  }
  const result = drive({ evaluate, waitFor, click })
  await expect(result).rejects.toThrow(diagnostic)
  await expect(result).rejects.not.toThrow("sensitive details")
})
