import { afterEach, expect, it, vi } from "vitest"
// @ts-expect-error The smoke harness is plain JavaScript without type declarations.
import { createSmokePage } from "../scripts/smoke-page.mjs"

const save = 'buttons.find(b => b.textContent === "Save").disabled'
const missing = "TypeError: Cannot read properties of undefined (reading 'disabled')"
const exception = (description: string) => ({
  result: { exceptionDetails: { exception: { className: description.split(":")[0], description } } },
})
const ready = { result: { result: { value: true } } }

function page(...responses: unknown[]) {
  vi.useFakeTimers()
  const send = vi.fn(async () => {
    const response = responses.shift()
    if (response instanceof Error) throw response
    return response
  })
  return { send, ...createSmokePage(send, vi.advanceTimersByTime, 'test"key') }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it("identifies the missing Save button in a long multiline check (#632)", async () => {
  const expression = `weekly.checked &&\n  ${"other.checked && ".repeat(50)}${save}`
  const error = await page(exception(missing)).evaluate(expression).catch((e: Error) => e)
  expect(error.message).toContain(missing)
  expect(error.message).toContain(save)
  expect(error.message).not.toContain("\n")
  expect(error.message.length).toBeLessThan(500)
})

it("omits both the key expression and any page error echoing it", async () => {
  const expression = `window.tenuvault.license.setKey(${JSON.stringify('test"key')})`
  await expect(page(exception('Error: test"key')).evaluate(expression)).rejects.toThrow(/^Saving the license key failed$/)
})

it.each([
  ["a missing element", exception(missing)],
  ["a reload (#655)", { error: { message: "Execution context was destroyed." } }],
])("keeps polling after %s", async (_, first) => {
  const { waitForCondition, send } = page(first, ready)
  expect(await waitForCondition(save)).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
})

it("reports the last page error once and returns false for the caller's assertion", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const { waitForCondition } = page(exception("Error: earlier"), exception(missing))
  expect(await waitForCondition(save, 500)).toBe(false)
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(missing))
})

it("clears a transient error when the condition later evaluates to false", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const pending = { result: { result: { value: false } } }
  const { waitForCondition } = page(exception(missing), pending, pending)
  expect(await waitForCondition(save, 750)).toBe(false)
  expect(warn).not.toHaveBeenCalled()
})

it.each([
  ["Runtime.evaluate timed out", new Error("Runtime.evaluate timed out")],
  ["Target crashed", { error: { message: "Target crashed" } }],
  ["SyntaxError", exception("SyntaxError: Unexpected token")],
  ["ReferenceError", exception("ReferenceError: buttons is not defined")],
])("fails immediately on %s", async (message, response) => {
  const { waitForCondition, send } = page(response, ready)
  await expect(waitForCondition(save)).rejects.toThrow(message)
  expect(send).toHaveBeenCalledTimes(1)
})
