import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers }) {
  // Settings hides the card when this list is empty. Keep the saved store read-only
  // and show the bulk Forget control on a list of harmless display metadata.
  ipcHandlers["proxy:saved"] = () => [{ proxy: "proxy.contoso.example", username: "Demo operator", saved: true }]
}

export function loadProxySignInFixture() {
  return loadBatch4Fixture("/portal/settings?section=signin", customize, { settings: true })
}
