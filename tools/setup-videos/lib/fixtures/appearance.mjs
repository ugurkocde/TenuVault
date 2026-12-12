import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/**
 * The appearance selector uses renderer localStorage. The capture host creates a
 * disposable browser profile, so it starts on System and only the demo profile changes.
 */
export function loadAppearanceFixture() {
  return loadBatch4Fixture("/portal/settings?section=appearance", () => undefined, { settings: true })
}
