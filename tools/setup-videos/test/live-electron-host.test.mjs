import assert from "node:assert/strict"
import test from "node:test"
import { openPreparedLiveHost } from "../lib/live-electron-host.mjs"

/**
 * @param {{ show?: () => Promise<void>, close?: () => Promise<void> }} [overrides]
 */
function createFakeHost(overrides = {}) {
  let closeCalls = 0
  const host = {
    page: {
      evaluate: async () => "ok",
    },
    show: overrides.show ?? (async () => {}),
    close: async () => {
      closeCalls += 1
      if (overrides.close) await overrides.close()
    },
  }
  return { host, getCloseCalls: () => closeCalls }
}

test("openPreparedLiveHost closes the host and rethrows when host.show() fails", async () => {
  const showError = new Error("window show failed")
  const { host, getCloseCalls } = createFakeHost({
    show: async () => { throw showError },
  })
  let prepareCalled = false

  await assert.rejects(
    () => openPreparedLiveHost({
      open: async () => host,
      prepare: async () => { prepareCalled = true },
      prepared: undefined,
      log: () => {},
    }),
    error => error === showError,
  )

  assert.equal(prepareCalled, false)
  assert.equal(getCloseCalls(), 1)
})

test("openPreparedLiveHost closes the host and rethrows when prepare() fails", async () => {
  const prepareError = new Error("onboarding failed")
  const { host, getCloseCalls } = createFakeHost()

  await assert.rejects(
    () => openPreparedLiveHost({
      open: async () => host,
      prepare: async () => { throw prepareError },
      prepared: { seed: 1 },
      log: () => {},
    }),
    error => error === prepareError,
  )

  assert.equal(getCloseCalls(), 1)
})

test("openPreparedLiveHost preserves the original prepare() error when host.close() rejects", async () => {
  const prepareError = new Error("prepare failed")
  const closeError = new Error("close failed")
  const { host, getCloseCalls } = createFakeHost({
    close: async () => { throw closeError },
  })

  await assert.rejects(
    () => openPreparedLiveHost({
      open: async () => host,
      prepare: async () => { throw prepareError },
      prepared: undefined,
      log: () => {},
    }),
    error => error === prepareError,
  )

  assert.equal(getCloseCalls(), 1)
})

test("openPreparedLiveHost returns the host without closing when show() and prepare() succeed", async () => {
  const { host, getCloseCalls } = createFakeHost()
  /** @type {unknown[]} */
  const seen = []
  /** @type {string[]} */
  const logs = []

  const result = await openPreparedLiveHost({
    open: async () => host,
    prepare: async (receivedHost, setup) => { seen.push(receivedHost, setup) },
    prepared: { marker: "ready" },
    log: line => { logs.push(line) },
  })

  assert.equal(result, host)
  assert.deepEqual(seen, [host, { marker: "ready" }])
  assert.deepEqual(logs, ["Preparing the app before recording.", "Prepared. Recording starts."])
  assert.equal(getCloseCalls(), 0)
})
