import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { Ring } from "../src/portal/components/dashboard/tiles"

it.each([94.9, 95, 100])("reserves the warning color for values below the success target (%s)", value => {
  const ring = renderToStaticMarkup(createElement(Ring, { value, marker: 95 }))
  expect(ring.includes("var(--color-coral-500)")).toBe(value < 95)
})
