import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { compareObjects } from "../src/portal/app/api/detect-drifts/route"
import { ChangeList } from "../src/portal/components/drift/change-list"
import { REDACTED } from "../src/shared/compliance/export"

const oma = (secretValue: string, plainValue: string, flags: { secretFlag?: boolean } = {}) => ({
  omaSettings: [
    { displayName: "Lab Wi-Fi key", omaUri: "./Lab/Key", ...(flags.secretFlag === false ? {} : { isEncrypted: true }), value: secretValue },
    { displayName: "Lab Mode", omaUri: "./Lab/Mode", isEncrypted: false, value: plainValue },
  ],
})

describe("drift page change list", () => {
  it("shows the redaction marker for a leaf OMA value whose setting is encrypted and keeps plain values", () => {
    const changes = compareObjects(oma("old-lab-secret", "plain-before"), oma("new-lab-secret", "plain-after"))
    expect(changes.map((change) => change.field)).toEqual(["omaSettings[Lab Wi-Fi key].value", "omaSettings[Lab Mode].value"])
    const html = renderToStaticMarkup(createElement(ChangeList, { changes }))
    expect(html).not.toMatch(/old-lab-secret|new-lab-secret/)
    expect(html).toContain(REDACTED)
    expect(html).toContain("plain-before")
    expect(html).toContain("plain-after")
  })

  it("masks a one-sided encrypted flag and leaves an absent side as it is", () => {
    const oneSided = compareObjects(oma("old-lab-secret", "same", { secretFlag: false }), oma("new-lab-secret", "same"))
    expect(renderToStaticMarkup(createElement(ChangeList, { changes: oneSided }))).not.toMatch(/old-lab-secret|new-lab-secret/)

    const added = renderToStaticMarkup(createElement(ChangeList, { changes: [{ field: "omaSettings[Lab Wi-Fi key].value", oldValue: null, newValue: "new-lab-secret", secret: true }] }))
    expect(added).not.toContain("new-lab-secret")
    expect(added).toContain(REDACTED)
    expect(added).toContain("Before: null")
  })
})
