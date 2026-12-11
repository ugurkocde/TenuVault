import { randomUUID } from "node:crypto"
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"

/** @import { JournalEvent, JournalResource, JournalState, RecoveryReadBack, RecoveryTarget } from "../types.ts" */
/** @typedef {Exclude<JournalEvent, { type: "cleanup-verified" | "rollback-verified" }>} WriteEvent */
/** @typedef {{ begin: Extract<JournalEvent, { type: "begin-create" | "begin-update" }>,
 *   owned?: JournalResource, verified: boolean, failed: boolean, recovered: boolean }} StepState */

export class RunJournalError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = "RunJournalError"
    this.code = code
  }
}

/** @param {unknown} value @returns {value is string} */
function nonempty(value) {
  return typeof value === "string" && value.trim() !== "" && value === value.trim()
}

/** @param {unknown} value @returns {value is JournalResource} */
function exactResource(value) {
  return !!value && typeof value === "object" && "id" in value && nonempty(value.id)
    && "scope" in value && nonempty(value.scope)
}

/** @param {JournalResource} left @param {JournalResource} right */
function sameResource(left, right) {
  return left.scope === right.scope && left.id === right.id
}

/** @param {unknown} value @returns {value is JournalState} */
function isJsonState(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonState)
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Object.values(value).every(isJsonState)
}

/** @param {JournalEvent} event */
function assertEvent(event) {
  if (!event || !nonempty(event.stepId)) {
    throw new RunJournalError("JOURNAL_INVALID_EVENT", "Each journal event needs a step ID.")
  }
  /** @param {boolean} condition */
  const require = condition => {
    if (!condition) throw new RunJournalError("JOURNAL_INVALID_EVENT", "Journal event has invalid recovery data.")
  }
  switch (event.type) {
    case "begin-create": require(nonempty(event.scope)); break
    case "begin-update": require(exactResource(event.resource) && isJsonState(event.before)); break
    case "owned": require(exactResource(event.resource)); break
    case "failed": require(nonempty(event.reason)); break
    case "verified":
    case "cleanup-verified":
    case "rollback-verified": break
    default: throw new RunJournalError("JOURNAL_INVALID_EVENT", "Unknown journal event type.")
  }
}

/** @param {JournalEvent[]} events */
function replay(events) {
  /** @type {Map<string, StepState>} */
  const steps = new Map()
  let halted = false
  for (const event of events) {
    assertEvent(event)
    const step = steps.get(event.stepId)
    /** @param {boolean} condition */
    const require = condition => {
      if (!condition) throw new RunJournalError("JOURNAL_INVALID_TRANSITION", "The event conflicts with the recorded step state.")
    }
    switch (event.type) {
      case "begin-create":
      case "begin-update":
        if (halted) throw new RunJournalError("JOURNAL_HALTED", "A recorded failure halted further write steps.")
        require(!step)
        steps.set(event.stepId, { begin: event, verified: false, failed: false, recovered: false })
        break
      case "owned":
        require(step?.begin.type === "begin-create" && !step.owned && !step.verified && step.begin.scope === event.resource.scope
          && ![...steps.values()].some(other => other.owned && sameResource(other.owned, event.resource)))
        if (step) step.owned = event.resource
        break
      case "verified":
        require(!!step && !step.failed && !step.verified && !step.recovered && (step.begin.type === "begin-update" || !!step.owned))
        if (step) step.verified = true
        break
      case "failed":
        require(!!step && !step.failed)
        if (step) step.failed = true
        halted = true
        break
      case "cleanup-verified":
        require(!!step?.owned && !step.recovered)
        if (step) step.recovered = true
        break
      case "rollback-verified":
        require(step?.begin.type === "begin-update" && !step.recovered)
        if (step) step.recovered = true
        break
    }
  }
  return { steps, halted }
}

/** @param {string} path @returns {JournalEvent[]} */
function loadEvents(path) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"))
    if (data?.version !== 1 || !Array.isArray(data.events)) throw new Error("Invalid journal format.")
    replay(data.events)
    return data.events
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return []
    throw new RunJournalError("JOURNAL_UNREADABLE", "The run journal is invalid or could not be read.")
  }
}

/**
 * The journal stores one resource per write step. Begin the step before
 * mutating and record the create response's exact ID as soon as it is known.
 * @param {string} path
 */
export function openRunJournal(path) {
  const resolvedPath = resolve(path)
  let events = loadEvents(resolvedPath)

  function assertCurrent() {
    if (!isDeepStrictEqual(loadEvents(resolvedPath), events)) {
      throw new RunJournalError("JOURNAL_CHANGED", "The journal changed on disk. Reload it and reconcile before continuing.")
    }
  }

  /** @param {JournalEvent} event */
  function append(event) {
    const lockPath = resolvedPath + ".lock"
    let lock
    try {
      lock = openSync(lockPath, "wx", 0o600)
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error
      throw new RunJournalError("JOURNAL_LOCKED", "The journal has a writer lock. Check the owner before recovering a stale lock.")
    }
    try {
      assertCurrent()
      const next = [...events, structuredClone(event)]
      replay(next)
      const pendingPath = resolvedPath + "." + randomUUID() + ".tmp"
      try {
        const fd = openSync(pendingPath, "wx", 0o600)
        try {
          writeFileSync(fd, JSON.stringify({ version: 1, events: next }, null, 2) + "\n")
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(pendingPath, resolvedPath)
        events = next
      } finally {
        if (existsSync(pendingPath)) unlinkSync(pendingPath)
      }
    } finally {
      closeSync(lock)
      unlinkSync(lockPath)
    }
  }

  function outstandingCleanup() {
    /** @type {RecoveryTarget[]} */
    const targets = []
    /** @type {Array<{ stepId: string, scope: string }>} */
    const unresolvedCreates = []
    for (const [stepId, { begin, owned, recovered }] of replay(events).steps) {
      if (recovered) continue
      if (begin.type === "begin-update") {
        targets.push({ stepId, kind: "rollback", resource: begin.resource, before: begin.before })
      } else if (owned) {
        targets.push({ stepId, kind: "cleanup", resource: owned })
      } else {
        unresolvedCreates.push({ stepId, scope: begin.scope })
      }
    }
    return structuredClone({ targets, unresolvedCreates })
  }

  return {
    /** @param {WriteEvent} event */
    append(event) {
      if (["cleanup-verified", "rollback-verified"].includes(event.type)) {
        throw new RunJournalError("JOURNAL_READBACK_REQUIRED", "Record recovery through exact-ID read-back verification.")
      }
      append(event)
    },
    outstandingCleanup,
    /** @param {(target: RecoveryTarget) => Promise<RecoveryReadBack>} readBack
     * @param {readonly RecoveryTarget[]} [requested] */
    verifyRecovery(readBack, requested) {
      return verifyRecovery({ append, assertCurrent, outstandingCleanup }, readBack, requested)
    },
    get halted() { return replay(events).halted },
    get events() { return structuredClone(events) },
  }
}

/**
 * Reconcile with an authoritative read of the exact scoped ID. The verifier
 * never invokes a mutation. A matching present resource is a cleanup
 * candidate only when the read independently proves this run's ownership.
 * Candidates describe the read-back and require a fresh ownership check at any
 * future deletion boundary.
 * @param {{ append: (event: JournalEvent) => void, assertCurrent: () => void,
 *   outstandingCleanup: () => { targets: RecoveryTarget[],
 *   unresolvedCreates: Array<{ stepId: string, scope: string }> } }} journal
 * @param {(target: RecoveryTarget) => Promise<RecoveryReadBack>} readBack
 * @param {readonly RecoveryTarget[]} [requested]
 */
async function verifyRecovery(journal, readBack, requested = journal.outstandingCleanup().targets) {
  journal.assertCurrent()
  const { targets, unresolvedCreates } = journal.outstandingCleanup()
  const plan = requested.map(target => {
    const recorded = targets.find(item => item.stepId === target.stepId && item.kind === target.kind
      && exactResource(target.resource) && sameResource(item.resource, target.resource))
    if (!recorded) {
      throw new RunJournalError("RECOVERY_TARGET_NOT_RECORDED", "Recovery can only inspect a pending exact ID recorded in the journal.")
    }
    return recorded
  })
  if (new Set(plan.map(target => target.stepId)).size !== plan.length) {
    throw new RunJournalError("RECOVERY_TARGET_DUPLICATE", "Reconcile each recorded step at most once per verification.")
  }
  /** @type {RecoveryTarget[]} */
  const verified = []
  /** @type {RecoveryTarget[]} */
  const cleanupCandidates = []
  /** @type {RecoveryTarget[]} */
  const unverified = []
  for (const target of plan) {
    /** @type {RecoveryReadBack} */
    let observed
    try {
      observed = await readBack(structuredClone(target))
    } catch {
      observed = { status: "inconclusive" }
    }
    journal.assertCurrent()
    const exact = observed && observed.status !== "inconclusive" && exactResource(observed.resource)
      && sameResource(target.resource, observed.resource)
    if (target.kind === "cleanup" && exact && observed.status === "absent") {
      journal.append({ type: "cleanup-verified", stepId: target.stepId })
      verified.push(target)
    } else if (target.kind === "rollback" && exact && observed.status === "present" && isDeepStrictEqual(observed.state, target.before)) {
      journal.append({ type: "rollback-verified", stepId: target.stepId })
      verified.push(target)
    } else if (target.kind === "cleanup" && exact && observed.status === "present" && observed.owned === true) {
      cleanupCandidates.push(target)
    } else {
      unverified.push(target)
    }
  }
  return { verified, cleanupCandidates, unverified, unresolvedCreates }
}
