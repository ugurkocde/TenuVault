/** The welcome screen to Microsoft's login page, as an admin with their own app registration goes. */
import { assert } from "./app.mjs"

const EXISTING_REGISTRATION = "I already have an app registration"

export const enabledButton = (label) =>
  `[...document.querySelectorAll("button")].find(button => !button.disabled && button.textContent.trim() === ${JSON.stringify(label)})`

/** Enters the tenant and app registration and starts the sign-in. Returns whether the app offered a sign-in method first. */
export async function startSignIn(app, tenantId, clientId) {
  assert(await app.waitForText("Welcome to TenuVault", 60_000), "The welcome screen did not appear.")
  await app.click("Connect your tenant")
  const ownApp = `document.querySelector('button[data-sign-in-method="ownApp"]:enabled')`
  const services = enabledButton("Continue with Intune")
  const existingRegistration = enabledButton(EXISTING_REGISTRATION)
  assert(await app.waitFor(`Boolean(${ownApp} || ${services} || ${existingRegistration})`), "The sign-in method, service choice or tenant connection step did not open.")
  const hasMethodChoice = await app.evaluate(`Boolean(${ownApp})`)
  if (hasMethodChoice) {
    await app.evaluate(`${ownApp}.click()`)
  } else if (await app.evaluate(`Boolean(${services})`)) {
    await app.click("Continue with Intune")
  }
  assert(await app.waitFor(`Boolean(${existingRegistration})`), "The tenant setup did not open.")
  // The wizard puts the existing-registration button inside a collapsed section.
  await app.evaluate(`${existingRegistration}.closest("details:not([open])")?.querySelector("summary")?.click()`)
  await app.click(EXISTING_REGISTRATION)
  assert(await app.waitFor(`Boolean(document.querySelector("input#tenant") && document.querySelector("input#clientId"))`), "The sign-in step did not open.")
  await app.fill("input#tenant", tenantId)
  await app.fill("input#clientId", clientId)
  await app.click("Sign in with Microsoft")
  assert(await app.waitFor(`/Complete the sign-in in your browser|Finish signing in in your browser/.test(document.body.innerText)`), "The app did not start the sign-in.")
  return hasMethodChoice
}
