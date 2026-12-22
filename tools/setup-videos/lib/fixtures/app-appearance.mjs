import { extendSettingsFixture } from "./settings-base.mjs"

// Appearance lives in the renderer's own storage, which starts empty in the disposable profile,
// so the app opens on "Use system setting". Nothing else is needed beyond the Settings base.
function customize() {}

export function loadAppAppearanceFixture() {
  return extendSettingsFixture("/portal/settings?section=signin", customize)
}
