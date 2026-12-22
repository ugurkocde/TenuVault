import { existsSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { isGuardedPrompt } from "./capture-state.mjs"
import { isInsideCanvas, isOpaqueFill, isRect, MissingMandatoryMaskError, scanTextForLeaks } from "./redaction.mjs"
import { escapeDrawtext } from "./theme-tokens.mjs"

export { ALLOWED_SYNTHETIC_DOMAINS, ALLOWED_SYNTHETIC_EMAILS } from "./redaction.mjs"

/** @import { CaptureManifest, LeakScanOptions, ScenarioSpec } from "../types.ts" */
/** @typedef {LeakScanOptions & { repoRoot?: string }} ContractOptions */

export const MAX_HOLD_SECONDS = 3
export const LIVE_REQUIRED_SCENARIO_IDS = new Set([
  "FV-06", "FV-07", "FV-09", "FV-16", "FV-17", "FV-19", "FV-24", "FV-25", "FV-33", "FV-39", "FV-41", "FV-42",
])
export const FLAGSHIP_VERTICAL_IDS = new Set([
  "FV-01", "FV-02", "FV-04", "FV-06", "FV-07", "FV-08", "FV-09", "FV-11", "FV-16", "FV-17", "FV-19",
])
const INTERNAL_VERTICAL_IDS = new Set(["FV-03", "FV-05", "FV-12", "FV-13", "FV-20", "FV-21", "FV-22", "FV-23", "FV-26", "FV-27", "FV-28", "FV-36", "FV-37", "FV-38", "FV-40"])

/** @param {string} id @param {unknown} mode @param {unknown} internalOnly */
export function allowsVerticalCut(id, mode, internalOnly) {
  return FLAGSHIP_VERTICAL_IDS.has(id)
    || (mode === "fixture" && internalOnly === true && INTERNAL_VERTICAL_IDS.has(id))
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** @param {unknown} value @returns {value is string} */
function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0
}

/** @param {unknown} value */
function isSha256(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value)
}

/** @param {unknown} value @param {number} minimum @returns {value is number} */
function atLeast(value, minimum) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum
}

/** @param {unknown} value @param {number} min @param {number} max */
function bounds(value, min, max) {
  return Array.isArray(value) && value.length === 2 && atLeast(value[0], min)
    && atLeast(value[1], min) && value[1] > value[0] && value[1] <= max
}

/** @param {unknown} value */
function drawtextSafe(value) {
  if (!nonempty(value)) return false
  try {
    escapeDrawtext(value)
    return true
  } catch {
    return false
  }
}

/** @param {unknown} masks @param {string} label @param {string[]} errors */
function validateMasks(masks, label, errors) {
  if (masks === undefined) return
  if (!Array.isArray(masks)) {
    errors.push(label + " must be an array.")
    return
  }
  const ids = new Set()
  for (const mask of masks) {
    if (!record(mask) || !nonempty(mask.id) || !nonempty(mask.selector) || !nonempty(mask.reason)
        || typeof mask.required !== "boolean" || (mask.fill !== undefined && !isOpaqueFill(mask.fill))
        || (mask.padding !== undefined && !atLeast(mask.padding, 0))
        || (mask.allowMultiple !== undefined && typeof mask.allowMultiple !== "boolean")) {
      errors.push(label + " contains an invalid mask anchor.")
      continue
    }
    if (ids.has(mask.id)) errors.push(label + " contains a duplicate mask ID.")
    ids.add(mask.id)
  }
}

/** @param {unknown} value @param {ContractOptions} options @param {string[]} errors */
function checkPrivacy(value, options, errors) {
  const seen = new WeakSet()
  /** @param {unknown} item */
  const visit = item => {
    if (typeof item === "string") {
      const kinds = new Set(scanTextForLeaks(item, options).findings.map(finding => finding.kind))
      for (const kind of kinds) errors.push("Scenario contains a privacy violation (" + kind + ").")
    } else if (item && typeof item === "object" && !seen.has(item)) {
      seen.add(item)
      for (const child of Object.values(item)) visit(child)
    }
  }
  visit(value)
}

export const FORBIDDEN_ON_SCREEN = /\bsimulat(?:e|ed|es|ing|ion)\b|\bdesktop demo\b/i

/** @param {unknown} spec @param {ContractOptions} [options] */
export function validateScenarioContract(spec, options = {}) {
  /** @type {string[]} */
  const errors = []
  /** @type {string[]} */
  const warnings = []
  if (!record(spec)) return { ok: false, errors: ["Scenario must be an object."], warnings }

  if (!nonempty(spec.id) || !/^FV-\d{2}$/.test(spec.id)) errors.push("Scenario id must have the form FV-XX.")
  if (!nonempty(spec.slug) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(spec.slug)) errors.push("Scenario slug must be lowercase kebab case.")
  if (!drawtextSafe(spec.title)) errors.push("Scenario title must contain safe, single-line text.")
  if (spec.mode !== "fixture" && spec.mode !== "live" && spec.mode !== "hybrid") errors.push("Scenario mode must be fixture, live, or hybrid.")
  if (spec.expectedDialogs !== undefined && (!Array.isArray(spec.expectedDialogs)
      || !spec.expectedDialogs.every(nonempty))) errors.push("Expected dialogs must be an array of nonempty titles.")
  if (spec.expectedPrompts !== undefined && (!Array.isArray(spec.expectedPrompts)
      || !spec.expectedPrompts.every(phrase => nonempty(phrase) && isGuardedPrompt(phrase)))) {
    errors.push("Expected prompts must be an array of exact phrases the capture guard refuses.")
  }
  if (spec.liveRequired !== undefined && typeof spec.liveRequired !== "boolean") {
    errors.push("liveRequired must be a boolean when supplied.")
  }
  if (spec.theme !== "app-charcoal-coral" && !(spec.theme === "legacy-navy" && spec.id === "FV-01")) {
    errors.push("Scenario theme must be app-charcoal-coral. The read-only legacy-navy preset is reserved for FV-01.")
  }

  const liveRequired = (typeof spec.id === "string" && LIVE_REQUIRED_SCENARIO_IDS.has(spec.id)) || spec.liveRequired === true
  if (liveRequired && spec.mode === "fixture") errors.push("The live-required policy forbids fixture capture mode.")
  if (spec.mode === "fixture" && !nonempty(spec.fixture)) errors.push("A fixture scenario must declare a fixture key.")
  if (spec.liveAdapter !== undefined && (spec.mode === "fixture" || !nonempty(spec.liveAdapter))) {
    errors.push("A fixture scenario cannot declare a live adapter, and live adapter references must be nonempty.")
  }

  const stepIds = new Set()
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) errors.push("Scenario must have at least one step.")
  for (const [index, step] of (Array.isArray(spec.steps) ? spec.steps : []).entries()) {
    const label = "Step " + (index + 1)
    if (!record(step)) {
      errors.push(label + " must be an object.")
      continue
    }
    if (!nonempty(step.id) || stepIds.has(step.id)) errors.push(label + " must have a unique, nonempty ID.")
    else stepIds.add(step.id)
    if (!drawtextSafe(step.caption) || !nonempty(step.action) || (step.chapter !== undefined && !drawtextSafe(step.chapter))) {
      errors.push(label + " requires a safe caption, action, and a safe chapter when supplied.")
    }
    if (step.resultProvenance !== "live" && step.resultProvenance !== "fixture") errors.push(label + " must declare resultProvenance.")
    if (spec.mode === "fixture" && step.resultProvenance !== "fixture") errors.push(label + " cannot declare a live result in fixture mode.")
    if (step.resultProvenance === "fixture") {
      if (spec.mode === "live") errors.push(label + " cannot declare a fixture result in live mode.")
      if (liveRequired) errors.push(label + " violates the live-required policy by declaring a fixture result.")
    }
    const ready = step.ready
    if (!record(ready) || !atLeast(ready.timeoutMs, Number.MIN_VALUE)
        || !(nonempty(ready.selector) || nonempty(ready.text) || (record(ready.role) && nonempty(ready.role.role)))
        || (ready.selector !== undefined && !nonempty(ready.selector))
        || (ready.text !== undefined && !nonempty(ready.text))
        || (ready.role !== undefined && (!record(ready.role) || !nonempty(ready.role.role)
          || (ready.role.name !== undefined && !nonempty(ready.role.name))))
        || (ready.stableMs !== undefined && (!atLeast(ready.stableMs, 0) || ready.stableMs > ready.timeoutMs))
        || (ready.dismissHover !== undefined && typeof ready.dismissHover !== "boolean")
        || (ready.forbidSelectors !== undefined && (!Array.isArray(ready.forbidSelectors) || !ready.forbidSelectors.every(nonempty)))) {
      errors.push(label + " requires a valid ready anchor and a positive timeoutMs.")
    }
    const focus = step.focus
    if (focus !== undefined && (!record(focus) || !nonempty(focus.id)
        || (focus.selector !== undefined && !nonempty(focus.selector))
        || (focus.fallbackRect !== undefined && !isRect(focus.fallbackRect))
        || (focus.padding !== undefined && !atLeast(focus.padding, 0))
        || (focus.zoomScale !== undefined && !atLeast(focus.zoomScale, 1))
        || (focus.minReadableWidth !== undefined && !atLeast(focus.minReadableWidth, Number.MIN_VALUE))
        || [focus.highlight, focus.crop16x9, focus.crop9x16].some(flag => flag !== undefined && typeof flag !== "boolean"))) {
      errors.push(label + " has an invalid focus anchor.")
    }
    if ([step.holdSeconds, step.verticalHoldSeconds].some(hold => hold !== undefined && !atLeast(hold, 0))
        || (step.stillName !== undefined && (!nonempty(step.stillName) || !/^[a-z0-9][a-z0-9_-]*(?:\.png)?$/i.test(step.stillName)))) {
      errors.push(label + " has an invalid hold duration or still name.")
    }
    if ([step.holdSeconds, step.verticalHoldSeconds].some(hold => typeof hold === "number" && hold > MAX_HOLD_SECONDS)) {
      errors.push(label + " exceeds the maximum hold/freeze limit of " + MAX_HOLD_SECONDS + " seconds.")
    }
    validateMasks(step.masks, label + " masks", errors)
  }
  // The owner decided on Dec 13, 2026 that published walkthroughs carry no demo badge or disclosure
  // and never call their content simulated or a desktop demo.
  if (spec.disclosure !== undefined) errors.push("Walkthroughs carry no demo disclosure. Remove the disclosure field.")
  const onScreen = [spec.title, ...(Array.isArray(spec.steps) ? spec.steps.flatMap(step => record(step) ? [step.caption, step.chapter] : []) : []),
    ...[spec.intro, spec.outro].flatMap(card => record(card) ? [card.eyebrow, card.title, ...(Array.isArray(card.subtitleLines) ? card.subtitleLines : [])] : [])]
  for (const text of onScreen) {
    if (typeof text === "string" && FORBIDDEN_ON_SCREEN.test(text)) errors.push("On-screen text must not call the walkthrough simulated or a desktop demo: " + text)
  }

  for (const [label, card] of Object.entries({ intro: spec.intro, outro: spec.outro })) {
    if (!record(card) || !drawtextSafe(card.eyebrow) || !drawtextSafe(card.title)
        || !Array.isArray(card.subtitleLines) || !card.subtitleLines.every(drawtextSafe)
        || !atLeast(card.durationSeconds, Number.MIN_VALUE)) {
      errors.push(label + " card requires drawtext-safe copy and a positive durationSeconds.")
    }
  }

  if (!bounds(spec.targetSeconds, 60, 120) && !bounds(spec.targetSeconds, 120, 180)) {
    errors.push("targetSeconds must be within 60–120 or 120–180 seconds.")
  }
  if (!stepIds.has(spec.posterStep)) errors.push("posterStep must identify a scenario step.")
  const vertical = spec.verticalCut
  if (vertical !== undefined && (!record(vertical) || typeof vertical.enabled !== "boolean")) {
    errors.push("verticalCut must declare whether it is enabled.")
  } else if (record(vertical) && vertical.enabled) {
    if (vertical.internalOnly !== undefined && typeof vertical.internalOnly !== "boolean") {
      errors.push("verticalCut.internalOnly must be a boolean.")
    }
    if (typeof spec.id !== "string" || !allowsVerticalCut(spec.id, spec.mode, vertical.internalOnly)) {
      errors.push("Vertical cuts require a flagship or an eligible internal fixture scenario.")
    }
    if (!bounds(vertical.targetSeconds, 20, 45)) errors.push("Vertical targetSeconds must be within 20–45 seconds.")
    if (!Array.isArray(vertical.stepIds) || !vertical.stepIds.length || !vertical.stepIds.every(id => stepIds.has(id))
        || new Set(vertical.stepIds).size !== vertical.stepIds.length) errors.push("Vertical stepIds must select unique existing scenario steps.")
    if ([vertical.introSeconds, vertical.outroSeconds].some(duration => duration !== undefined && !atLeast(duration, Number.MIN_VALUE))) {
      errors.push("Vertical cards require positive durations when overridden.")
    }
  }

  validateMasks(spec.mandatoryMasks, "Mandatory masks", errors)
  if (!Array.isArray(spec.sourceAnchors) || !spec.sourceAnchors.length
      || !spec.sourceAnchors.every(anchor => nonempty(anchor) && !isAbsolute(anchor) && !anchor.split(sep).includes(".."))) {
    errors.push("sourceAnchors must contain nonempty repository-relative paths.")
  } else if (options.repoRoot) {
    const root = resolve(options.repoRoot)
    for (const [index, anchor] of spec.sourceAnchors.entries()) {
      const location = resolve(root, anchor)
      const fromRoot = relative(root, location)
      if (isAbsolute(anchor) || !fromRoot || fromRoot === ".." || fromRoot.startsWith(".." + sep) || !existsSync(location)) {
        errors.push("Source anchor " + (index + 1) + " is missing or outside the repository.")
      }
    }
  }
  checkPrivacy(spec, options, errors)
  return { ok: errors.length === 0, errors, warnings }
}

/** @param {unknown} spec @param {ContractOptions} [options] @returns {asserts spec is ScenarioSpec} */
export function assertValidScenarioContract(spec, options = {}) {
  const result = validateScenarioContract(spec, options)
  if (!result.ok) throw new Error(result.errors.join("\n"))
}

/**
 * @param {ScenarioSpec} spec @param {CaptureManifest} manifest
 * @param {{ throwOnMissingMask?: boolean }} [options]
 */
export function validateCaptureManifest(spec, manifest, options = {}) {
  /** @type {string[]} */
  const errors = []
  if (!manifest || manifest.schemaVersion !== 1 || manifest.scenarioId !== spec.id || manifest.mode !== spec.mode
      || manifest.fps !== 30 || manifest.width !== 1920 || manifest.height !== 1080) {
    errors.push("Capture must match the scenario and mode, using schema 1 and 1920×1080 at 30 fps.")
  }
  if (!manifest || !isSha256(manifest.sourceSha256)
      || !Number.isSafeInteger(manifest.totalFrames) || manifest.totalFrames <= 0) {
    errors.push("Capture requires a valid sourceSha256 and a positive totalFrames count.")
  }
  const appBuild = manifest?.appBuild
  if (!record(appBuild) || !nonempty(appBuild.packageVersion) || typeof appBuild.gitCommit !== "string"
      || !/^(?:[0-9a-f]{40}|unknown)$/i.test(appBuild.gitCommit) || typeof appBuild.gitDirty !== "boolean"
      || ![appBuild.mainEntrySha256, appBuild.preloadEntrySha256, appBuild.rendererIndexSha256, appBuild.rendererAssetsSha256].every(isSha256)) {
    errors.push("Capture requires a valid appBuild identity with a package version, Git state, and four SHA-256 hashes.")
  }
  if (!Array.isArray(manifest?.stepCaptures)) return { ok: false, errors: [...errors, "Capture has no stepCaptures array."] }
  if (manifest.stepCaptures.length !== spec.steps.length) errors.push("Capture must contain exactly one entry per scenario step.")
  const markers = Array.isArray(manifest.markers) ? manifest.markers : []
  // Click markers are optional. Each one needs the target rectangle and an in-frame cursor point.
  if (markers.some(marker => marker?.type === "click" && (!isRect(marker.rect) || !Number.isSafeInteger(marker.frame)
      || !record(marker.point) || !Number.isFinite(marker.point.x) || !Number.isFinite(marker.point.y)
      || marker.point.x < 0 || marker.point.y < 0 || marker.point.x > manifest.width || marker.point.y > manifest.height
      || !spec.steps.some(step => step.id === marker.stepId)))) {
    errors.push("Capture click markers need a target rectangle, an in-frame cursor point, an integer frame and a known step.")
  }
  let previousEnd = 0
  for (const [index, step] of spec.steps.entries()) {
    const capture = manifest.stepCaptures[index]
    const label = "Capture step " + (index + 1)
    if (!capture || capture.stepId !== step.id) {
      errors.push(label + " is missing or out of scenario order.")
      continue
    }
    if (capture.readyVerified !== true || capture.spinnerCount !== 0) errors.push(label + " failed readiness or still has spinners.")
    if (capture.resultProvenance !== step.resultProvenance) errors.push(label + " has mismatched result provenance.")
    const { readyFrame, endFrame } = capture
    const readyEvents = markers.filter(marker => marker?.type === "ready" && marker.stepId === step.id)
    if (readyEvents.length !== 1 || readyEvents[0].frame !== readyFrame
        || readyEvents[0].readyOk !== true || readyEvents[0].spinnerCount !== 0) {
      errors.push(label + " must have one verified ready event at its ready frame with zero spinners.")
    }
    if (![readyFrame, endFrame].every(Number.isSafeInteger) || readyFrame < previousEnd || endFrame <= readyFrame || endFrame > manifest.totalFrames) {
      errors.push(label + " has invalid or overlapping frame bounds.")
    } else {
      previousEnd = endFrame
    }
    if (capture.focusRect !== undefined && (!isRect(capture.focusRect) || !isInsideCanvas(capture.focusRect, manifest))) {
      errors.push(label + " has an invalid focus rectangle.")
    }
    const masks = Array.isArray(capture.masks) ? capture.masks : []
    if (!Array.isArray(capture.masks)) errors.push(label + " must provide a masks array.")
    const required = [...(spec.mandatoryMasks ?? []), ...(step.masks ?? [])].filter(mask => mask.required)
    for (const anchor of required) {
      const matches = masks.filter(mask => mask?.id === anchor.id && mask.selector === anchor.selector)
      if (!matches.length || (!anchor.allowMultiple && matches.length !== 1) || matches.some(mask => (
        !isRect(mask.rect, 4) || !isInsideCanvas(mask.rect, manifest) || !isOpaqueFill(mask.fill)
      ))) {
        const detail = label + " lacks a valid in-frame required mask (" + anchor.id + ")."
        if (options.throwOnMissingMask) throw new MissingMandatoryMaskError(anchor.id, detail)
        errors.push(detail)
      }
    }
    if (masks.some(mask => !mask || !isRect(mask.rect) || !isInsideCanvas(mask.rect, manifest) || !isOpaqueFill(mask.fill))) {
      errors.push(label + " contains an invalid resolved mask.")
    }
  }
  return { ok: errors.length === 0, errors }
}
