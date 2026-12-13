import { assertExpectedCaptureText } from "./capture-state.mjs"
import { validateCaptureManifest } from "./contract.mjs"
import { scanTextForLeaks } from "./redaction.mjs"

/** @import { AppBuildIdentity, CaptureManifest, CapturedMarker, FocusAnchor, MaskAnchor, ReadyAnchor, Rect, ResolvedMask, ScenarioSpec, StepCapture } from "../types.ts" */

// A step engine for captures that move between more than one window, such as the live
// Azure Portal and the fixture desktop app. It writes the same markers and step captures
// as the offline fixture runner in electron-host.mjs, so edit, cut-vertical and verify
// treat both alike. Every side effect is injected, which keeps the engine testable.

export const FPS = 30

/** An engine failure whose message names only scenario data, so it is safe to log. */
export class CaptureError extends Error {
  /** @param {string} message @param {ErrorOptions} [options] */
  constructor(message, options) {
    super(message, options)
    this.name = "CaptureError"
  }
}

/**
 * One window the engine can observe.
 * @typedef {{
 *   name: string,
 *   waitReady: (anchor: ReadyAnchor) => Promise<void>,
 *   paint: () => Promise<void>,
 *   measureFocus: (anchor: FocusAnchor) => Promise<Rect | undefined>,
 *   measureMasks: (anchors: MaskAnchor[], fill: string) => Promise<ResolvedMask[]>,
 *   auditText: () => Promise<string[]>,
 *   check?: () => Promise<void>,
 * }} CaptureSurface
 */
/** @typedef {{ rect: Rect, point: { x: number, y: number } }} ClickTarget */
/** @typedef {(id: string, prepare?: () => Promise<void>, perform?: () => Promise<void>) => Promise<void>} StepRunner */
/** @typedef {(options?: { focus?: boolean }) => Promise<void>} StepObserver */

/** @param {Rect} a @param {Rect} b */
export function unionRect(a, b) {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y }
}

/**
 * @param {{ spec: ScenarioSpec, maskFill: string, waitForFrame: () => Promise<number>, signal?: AbortSignal }} options
 */
export function createStepEngine({ spec, maskFill, waitForFrame, signal }) {
  /** @type {CapturedMarker[]} */
  const markers = []
  /** @type {StepCapture[]} */
  const stepCaptures = []
  /** @type {Set<string>} */
  const audit = new Set()
  /** @type {string | undefined} */
  let currentStep
  /** @type {CaptureSurface | undefined} */
  let surface
  let readyPassed = false
  /** @type {StepObserver | undefined} */
  let observeStep

  const active = () => {
    if (!surface) throw new CaptureError("The capture engine has no window to observe.")
    return surface
  }
  /** @param {CapturedMarker["type"]} type @param {Partial<CapturedMarker>} [detail] */
  const mark = async (type, detail = {}) => {
    signal?.throwIfAborted()
    const stepId = currentStep
    if (!stepId) throw new CaptureError("Capture markers require an active step.")
    const captured = await waitForFrame()
    await surface?.check?.()
    signal?.throwIfAborted()
    const frame = type === "step-end" ? captured + 1 : captured
    markers.push({ ...detail, type, stepId, frame, timeSeconds: frame / FPS })
    return frame
  }

  /** @type {StepRunner} */
  const step = async (id, prepare, perform) => {
    const stepSpec = spec.steps[stepCaptures.length]
    if (currentStep || stepSpec?.id !== id) throw new CaptureError("Capture step is missing or out of scenario order: " + id)
    await surface?.check?.()
    currentStep = id
    readyPassed = false
    await mark("step-start")
    await prepare?.()
    const view = active()
    await view.waitReady(stepSpec.ready)
    await view.check?.()
    await view.paint()
    readyPassed = true
    const readyFrame = await mark("ready", { readyOk: true, spinnerCount: 0 })
    /** @type {Rect | undefined} */
    let focusRect
    /** @type {ResolvedMask[]} */
    const masks = []
    const anchors = [...(spec.mandatoryMasks ?? []), ...(stepSpec.masks ?? [])]
    observeStep = async ({ focus = true } = {}) => {
      signal?.throwIfAborted()
      const current = active()
      if (focus && stepSpec.focus) {
        const rect = await current.measureFocus(stepSpec.focus)
        if (!rect) throw new CaptureError("No visible focus rectangle for step " + id)
        focusRect = focusRect ? unionRect(focusRect, rect) : rect
        await mark("focus", { rect })
      }
      const measured = await current.measureMasks(anchors, maskFill)
      await mark("mask", { masks: measured })
      for (const mask of measured) {
        const multiple = anchors.find(anchor => anchor.id === mask.id)?.allowMultiple
        const prior = masks.find(entry => entry.id === mask.id && (!multiple || (
          entry.rect.x === mask.rect.x && entry.rect.y === mask.rect.y
          && entry.rect.width === mask.rect.width && entry.rect.height === mask.rect.height
        )))
        if (prior) prior.rect = unionRect(prior.rect, mask.rect)
        else masks.push({ ...mask, rect: { ...mask.rect } })
      }
      for (const line of await current.auditText()) {
        assertExpectedCaptureText(line, spec.expectedPrompts)
        if (!scanTextForLeaks(line).ok) throw new CaptureError("Capture DOM audit detected an unredacted value at step " + id)
        audit.add(line)
      }
    }
    await observeStep({ focus: false })
    await mark("action", { note: stepSpec.action })
    if (perform) await perform()
    await observeStep()
    const endFrame = await mark("step-end")
    observeStep = undefined
    currentStep = undefined
    await surface?.check?.()
    stepCaptures.push({ stepId: id, readyFrame, endFrame, readyVerified: true, spinnerCount: 0,
      focusRect, masks, resultProvenance: stepSpec.resultProvenance })
  }

  return {
    markers, stepCaptures, audit, step,
    /** @param {CaptureSurface} next Switch windows outside a step or before its ready check. */
    use(next) {
      if (currentStep && readyPassed) throw new CaptureError("The capture window cannot change after a step is ready.")
      surface = next
    },
    /** @type {StepObserver} */
    observe: async options => {
      if (!observeStep) throw new CaptureError("DOM observations require an active, ready step.")
      return observeStep(options)
    },
    /** Records an action note inside a step. @param {string} note */
    note: async note => { if (currentStep) await mark("action", { note }) },
    /** Pass as smoothClick's onArrive: the cursor is on the target. @param {ClickTarget} target */
    onArrive: async target => { if (currentStep) await mark("click", { rect: target.rect, point: target.point }) },
  }
}

/**
 * Seconds the landscape (or vertical) edit will run, from the captured step spans.
 * @param {ScenarioSpec} spec @param {StepCapture[]} stepCaptures @param {boolean} [vertical]
 */
export function projectedEditSeconds(spec, stepCaptures, vertical = false) {
  const cut = vertical ? spec.verticalCut : undefined
  const ids = cut ? cut.stepIds : spec.steps.map(step => step.id)
  let frames = Math.round((cut?.introSeconds ?? spec.intro.durationSeconds) * FPS) + Math.round((cut?.outroSeconds ?? spec.outro.durationSeconds) * FPS)
  for (const id of ids) {
    const step = spec.steps.find(item => item.id === id)
    const capture = stepCaptures.find(item => item.stepId === id)
    if (!step || !capture) throw new CaptureError("Missing step capture for " + id)
    frames += capture.endFrame - capture.readyFrame + Math.round(((vertical ? step.verticalHoldSeconds ?? step.holdSeconds : step.holdSeconds) ?? 0) * FPS)
  }
  return frames / FPS
}

/**
 * @param {{
 *   spec: ScenarioSpec, sourceVideo: string, sourceSha256: string, totalFrames: number,
 *   markers: CapturedMarker[], stepCaptures: StepCapture[], audit: Iterable<string>,
 *   appBuild: AppBuildIdentity, toolVersions: Record<string, string>, clockSeed?: string, capturedAt?: string,
 * }} input
 * @returns {CaptureManifest}
 */
export function buildCaptureManifest(input) {
  const { spec, totalFrames, markers } = input
  for (const marker of markers) {
    if (marker.frame > (marker.type === "step-end" ? totalFrames : totalFrames - 1)) {
      throw new CaptureError("Capture marker exceeds the decoded frame count for " + marker.stepId + ".")
    }
  }
  /** @type {CaptureManifest} */
  const manifest = {
    schemaVersion: 1, scenarioId: spec.id, mode: spec.mode, sourceVideo: input.sourceVideo, sourceSha256: input.sourceSha256,
    fps: FPS, width: 1920, height: 1080, totalFrames, capturedAt: input.capturedAt ?? new Date().toISOString(),
    ...(input.clockSeed ? { clockSeed: input.clockSeed } : {}),
    markers, stepCaptures: input.stepCaptures, domAuditText: [...input.audit], appBuild: input.appBuild, toolVersions: input.toolVersions,
  }
  const validation = validateCaptureManifest(spec, manifest, { throwOnMissingMask: true })
  if (!validation.ok) throw new CaptureError(validation.errors.join("\n"))
  return manifest
}
