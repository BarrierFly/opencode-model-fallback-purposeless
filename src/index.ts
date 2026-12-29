/**
 * opencode-model-fallback
 *
 * Multi-chain model fallback for OpenCode V2.
 *
 * Behaviour summary:
 * - `fallbacks` is a list of chains (ordered model references).
 * - The plugin intercepts model-call failures inside the `retry` hook, before
 *   OpenCode gives up, and switches the failed agent (or the whole session
 *   tree for provider-wide failures) to the next model in the chain. No
 *   synthetic "continue" message is ever sent: OpenCode retries the same step
 *   with the same context (messages/tools/system) on the new model.
 * - A failed model must be in a non-final position of a chain; the next entry is
 *   never skipped, so an unavailable/invalid entry blocks fallback instead of
 *   jumping past it.
 * - If the same failed model maps to more than one distinct next entry across
 *   chains/positions, the fallback is considered ambiguous and no switch occurs.
 * - Retryable failures are first left to OpenCode's native retry. The plugin
 *   reserves one retry slot for every remaining fallback model and switches on
 *   the last reserved slot; non-retryable failures switch immediately.
 * - When a switch happens for the failed session, `event.decision` becomes
 *   `{ retry: true, delay: 0 }` so the same step is retried with the new model.
 * - Failures are classified by scope. Request/context-local failures (rate
 *   limits, content filters, invalid requests/outputs, timeouts) switch only
 *   the failed agent's session. Provider-wide failures (no route, transport,
 *   auth, quota, provider-internal, unknown, ...) switch the whole session
 *   tree (root + descendants), but only for sessions whose working and
 *   designated models both equal the failed model.
 * - Fallback decisions (switches, switch failures and blocked switches) are
 *   reported as a synthetic message in the failed session (or the switched
 *   session), so they appear in the transcript; the same text still goes to
 *   stderr.
 * - Recently failed models are cooled down for `cooldownMs` (default 5 min),
 *   but only when a switch actually happens.
 */

import { Plugin } from "@opencode/plugin"

import { resolveConfig, type ModelRef } from "./config.ts"
import {
  Cooldowns,
  MAX_FALLBACK_SLOTS,
  fallbackDepth,
  failureScope,
  formatRef,
  isAvailable,
  isUserAbort,
  refToModel,
  resolveFallback,
  sameRef,
  toRef,
  type FallbackCandidate,
} from "./fallback.ts"

interface Disposable {
  dispose?: () => unknown
}

interface SessionTime {
  archived?: unknown
}

interface SessionLike {
  id: string
  parentID?: string | null
  agent?: string
  model?: unknown
  time?: SessionTime
}

const SESSION_PAGE_LIMIT = 100
const MAX_SESSION_PAGES = 1000

/**
 * OpenCode 2.6.x retries a failed model call up to 10 times, so the `retry`
 * hook sees attempt numbers 2..11. Each remaining fallback model needs one of
 * those slots, which caps the number of usable fallback steps at 10.
 */
const MAX_ATTEMPT = 11

export default Plugin.define({
  id: "model-fallback",

  async setup(ctx) {
    const { config, warnings } = resolveConfig(ctx?.options)

    for (const warning of warnings) {
      console.error(`model-fallback: ${warning}`)
    }

    const cooldowns = new Cooldowns(config.cooldownMs)
    const workingModels = new Map<string, ModelRef>()
    const warned = new Set<string>()
    const controller = new AbortController()

    let retryRegistration: Disposable | undefined
    let eventLoop: Promise<void> | undefined

    /**
     * Report a fallback decision once per session/model/reason, both to stderr
     * (captured by the host process) and as a synthetic message in the failed
     * session itself, so the user sees it in the transcript.
     */
    function warnOnce(key: string, sessionID: string, message: string): void {
      if (warned.has(key)) return
      warned.add(key)
      console.error(message)
      void showInSession(sessionID, message)
    }

    /** Append a notice to the session transcript. Never throws; logs on failure. */
    async function showInSession(sessionID: string, message: string): Promise<void> {
      if (typeof ctx?.session?.synthetic !== "function") return
      try {
        await ctx.session.synthetic({
          sessionID,
          text: message,
          description: "model-fallback",
          resume: false,
        })
      } catch (error) {
        console.error(
          `model-fallback: could not show fallback notice in session ${sessionID}: ${describeError(error)}`,
        )
      }
    }

    // ---------------------------------------------------------------------
    // OpenCode API helpers (all optional calls are guarded).
    // ---------------------------------------------------------------------
    async function listAvailable(): Promise<readonly unknown[]> {
      try {
        const result = await ctx.model.list()
        if (Array.isArray(result)) return result
        if (isRecord(result) && Array.isArray(result.data)) return result.data
        return []
      } catch (error) {
        console.error(`model-fallback: could not list models: ${describeError(error)}`)
        return []
      }
    }

    async function getSession(sessionID: string): Promise<SessionLike | undefined> {
      try {
        const session = await ctx.session.get({ sessionID })
        return toSession(session)
      } catch (error) {
        console.error(`model-fallback: could not get session ${sessionID}: ${describeError(error)}`)
        return undefined
      }
    }

    async function listAllSessions(): Promise<SessionLike[]> {
      const sessions: SessionLike[] = []
      const seenCursors = new Set<string>()
      let cursor: string | undefined
      let pages = 0

      while (pages < MAX_SESSION_PAGES) {
        pages += 1
        const result = await ctx.session.list({
          limit: SESSION_PAGE_LIMIT,
          order: "asc",
          ...(cursor ? { cursor } : {}),
        })
        const data = Array.isArray(result)
          ? result
          : isRecord(result) && Array.isArray(result.data)
            ? result.data
            : []
        for (const item of data) {
          const session = toSession(item)
          if (session) sessions.push(session)
        }
        if (Array.isArray(result)) break

        const next = isRecord(result) && isRecord(result.cursor) ? result.cursor.next : undefined
        if (typeof next !== "string" || next.length === 0) break
        if (seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }

      return sessions
    }

    async function loadAgentModels(): Promise<Map<string, ModelRef>> {
      const agentModels = new Map<string, ModelRef>()
      try {
        const result = await ctx.agent.list()
        const data = Array.isArray(result)
          ? result
          : isRecord(result) && Array.isArray(result.data)
            ? result.data
            : []
        for (const agent of data) {
          if (!isRecord(agent) || typeof agent.id !== "string") continue
          const ref = toRef(agent.model)
          if (ref) agentModels.set(agent.id, ref)
        }
      } catch (error) {
        console.error(`model-fallback: could not list agents: ${describeError(error)}`)
      }
      return agentModels
    }

    /**
     * Build the root + descendant tree for the failed session. Falls back to the
     * failed session and its ancestors when the full session list is unavailable.
     */
    async function collectSessionTree(
      failedSessionID: string,
    ): Promise<{ sessions: SessionLike[]; containsFailed: boolean }> {
      let all: SessionLike[] | undefined
      try {
        all = await listAllSessions()
      } catch (error) {
        console.error(`model-fallback: could not list sessions: ${describeError(error)}`)
      }

      if (all) {
        const byId = new Map(all.map((session) => [session.id, session]))
        const failed = byId.get(failedSessionID)
        if (failed) {
          const seen = new Set<string>()
          let root = failed
          while (root.parentID && !seen.has(root.id)) {
            seen.add(root.id)
            const parent = byId.get(root.parentID)
            if (!parent) break
            root = parent
          }

          const children = new Map<string, SessionLike[]>()
          for (const session of all) {
            if (!session.parentID) continue
            const list = children.get(session.parentID) ?? []
            list.push(session)
            children.set(session.parentID, list)
          }

          const tree: SessionLike[] = []
          const visited = new Set<string>()
          const queue: SessionLike[] = [root]
          while (queue.length > 0) {
            const session = queue.shift()
            if (!session || visited.has(session.id)) continue
            visited.add(session.id)
            tree.push(session)
            for (const child of children.get(session.id) ?? []) queue.push(child)
          }

          return { sessions: tree, containsFailed: visited.has(failedSessionID) }
        }
      }

      const sessions: SessionLike[] = []
      const visited = new Set<string>()
      let current = await getSession(failedSessionID)
      const failed = current
      while (current && !visited.has(current.id)) {
        visited.add(current.id)
        sessions.push(current)
        if (!current.parentID) break
        current = await getSession(current.parentID)
      }
      return { sessions, containsFailed: failed !== undefined }
    }

    /**
     * The session's designated model: explicit session model, then its agent's
     * configured model, then its tracked working model.
     */
    function designatedModel(
      session: SessionLike,
      agentModels: ReadonlyMap<string, ModelRef>,
    ): ModelRef | undefined {
      const sessionModel = toRef(session.model)
      if (sessionModel) return sessionModel
      if (typeof session.agent === "string") {
        const agentModel = agentModels.get(session.agent)
        if (agentModel) return agentModel
      }
      return workingModels.get(session.id)
    }

    // ---------------------------------------------------------------------
    // Core: intercept a model-call failure inside the retry hook.
    // ---------------------------------------------------------------------
    async function handleRetry(event: any): Promise<void> {
      if (!isRecord(event)) return
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
      if (!sessionID) return

      const failed = toRef(event.model)
      if (!failed) return
      workingModels.set(sessionID, failed)

      const error = event.error
      if (!isModelCallFailure(error)) {
        warnOnce(
          `ignored|${sessionID}|${formatRef(failed)}|${errorType(error)}`,
          sessionID,
          `model-fallback: not switching from ${formatRef(failed)}: error ${describeFailure(error)} is not a provider failure`,
        )
        return
      }
      if (isUserAbort(error)) {
        warnOnce(
          `abort|${sessionID}|${formatRef(failed)}|${errorType(error)}`,
          sessionID,
          `model-fallback: not switching from ${formatRef(failed)}: error ${describeFailure(error)} is a user abort`,
        )
        return
      }

      const decision = event.decision
      const openCodeWillRetry = isRecord(decision) && decision.retry === true
      const attempt =
        typeof event.attempt === "number" && Number.isFinite(event.attempt) ? event.attempt : 1
      const scope = failureScope(error)
      const failure = `${describeFailure(error, scope)} (attempt ${attempt})`

      const now = Date.now()
      const resolution = resolveFallback(config.fallbacks, failed)

      if (resolution.kind === "none") {
        warnOnce(
          `none|${sessionID}|${formatRef(failed)}`,
          sessionID,
          `model-fallback: not switching from ${formatRef(failed)}: no fallback model is configured after it; failure: ${failure}`,
        )
        return
      }

      if (resolution.kind === "conflict") {
        warnOnce(
          `conflict|${sessionID}|${formatRef(failed)}`,
          sessionID,
          `model-fallback: ${formatRef(failed)} has conflicting fallbacks: ${describeCandidates(resolution.candidates)}; not switching; failure: ${failure}`,
        )
        return
      }

      if (resolution.kind === "invalid") {
        warnOnce(
          `invalid|${sessionID}|${formatRef(failed)}`,
          sessionID,
          `model-fallback: the fallback for ${formatRef(failed)} is not a usable model (${describeCandidates(resolution.candidates)}); not switching; failure: ${failure}`,
        )
        return
      }

      const target = resolution.ref
      if (sameRef(target, failed)) {
        warnOnce(
          `self|${sessionID}|${formatRef(failed)}`,
          sessionID,
          `model-fallback: not switching from ${formatRef(failed)}: the configured fallback points to the same model; failure: ${failure}`,
        )
        return
      }

      if (openCodeWillRetry) {
        // Reserve one retry slot per remaining fallback model. Native retries
        // run first; the switch happens on the last reserved slot.
        const depth = Math.min(Math.max(fallbackDepth(config.fallbacks, failed), 1), MAX_FALLBACK_SLOTS)
        if (attempt < MAX_ATTEMPT + 1 - depth) return
      }

      const available = await listAvailable()
      if (!isAvailable(target, available)) {
        warnOnce(
          `unavailable|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          `model-fallback: no available fallback model for ${formatRef(failed)}; ${formatRef(target)} is unavailable; failure: ${failure}`,
        )
        return
      }
      if (cooldowns.isCooling(target, now)) {
        warnOnce(
          `cooling|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          `model-fallback: no available fallback model for ${formatRef(failed)}; ${formatRef(target)} is cooling down; failure: ${failure}`,
        )
        return
      }

      const agentModels = await loadAgentModels()
      const switched = new Set<string>()

      let sessions: SessionLike[]
      let containsFailed: boolean
      let failedSessionBefore: SessionLike | undefined

      if (scope === "local") {
        // A request/context-local failure says nothing about other agents, so
        // only the failed session is considered. No session listing is needed.
        failedSessionBefore = await getSession(sessionID)
        if (!failedSessionBefore) return
        sessions = [failedSessionBefore]
        containsFailed = true
      } else {
        const tree = await collectSessionTree(sessionID)
        sessions = tree.sessions
        containsFailed = tree.containsFailed
        failedSessionBefore = tree.sessions.find((session) => session.id === sessionID)
      }

      const failedDesignatedBefore = failedSessionBefore
        ? designatedModel(failedSessionBefore, agentModels)
        : undefined

      for (const session of sessions) {
        if (session.time?.archived) continue

        const designated = designatedModel(session, agentModels)
        const working = workingModels.get(session.id) ?? designated
        if (!designated || !working) continue
        if (!sameRef(failed, designated) || !sameRef(failed, working)) continue

        try {
          await ctx.session.switchModel({ sessionID: session.id, model: refToModel(target) })
          switched.add(session.id)
          const message = `model-fallback: switched session ${session.id} from ${formatRef(failed)} to ${formatRef(target)}; failure: ${failure}`
          console.error(message)
          await showInSession(session.id, message)
        } catch (switchError) {
          const message = `model-fallback: failed to switch session ${session.id} from ${formatRef(failed)} to ${formatRef(target)}: ${describeError(switchError)}; failure: ${failure}`
          console.error(message)
          await showInSession(session.id, message)
        }
      }

      if (switched.size === 0) {
        warnOnce(
          `noswitch|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          `model-fallback: not switching from ${formatRef(failed)} to ${formatRef(target)}: no eligible session (working and designated models must both match the failed model); failure: ${failure}`,
        )
      }

      // Only cool the failed model down once a switch really happened; native
      // retries before that must not poison the chain.
      if (switched.size > 0) cooldowns.markFailed(failed, now)

      if (!containsFailed) return
      if (!failedSessionBefore || failedSessionBefore.time?.archived) return

      const shouldForceRetry =
        switched.has(sessionID) ||
        (failedDesignatedBefore !== undefined && sameRef(failedDesignatedBefore, target))
      if (!shouldForceRetry) return

      event.decision = { retry: true, delay: 0 }
    }

    // ---------------------------------------------------------------------
    // Retry hook: intercept failures and decide whether to switch models.
    // ---------------------------------------------------------------------
    if (typeof ctx?.session?.hook === "function") {
      try {
        const registration = await ctx.session.hook("retry", async (event: any) => {
          try {
            await handleRetry(event)
          } catch (error) {
            console.error(`model-fallback: fallback handling failed: ${describeError(error)}`)
          }
        })
        if (registration) retryRegistration = registration
      } catch (error) {
        console.error(`model-fallback: could not register retry hook: ${describeError(error)}`)
      }
    }

    // ---------------------------------------------------------------------
    // Event subscription: working-model tracking only.
    // ---------------------------------------------------------------------
    if (typeof ctx?.event?.subscribe === "function") {
      const eventTypes = ["session.step.started", "session.deleted"] as const

      let iterator: AsyncIterable<unknown> | undefined
      try {
        iterator = ctx.event.subscribe({ types: eventTypes, signal: controller.signal })
      } catch (error) {
        console.error(`model-fallback: could not subscribe to events: ${describeError(error)}`)
      }

      if (iterator) {
        const stream = iterator
        eventLoop = (async () => {
          try {
            for await (const event of stream) {
              if (controller.signal.aborted) break
              try {
                await handleEvent(event as any)
              } catch (error) {
                console.error(`model-fallback: failed to handle event: ${describeError(error)}`)
              }
            }
          } catch (error) {
            if (!controller.signal.aborted) {
              console.error(`model-fallback: event subscription stopped: ${describeError(error)}`)
            }
          }
        })()
      }
    } else {
      console.error("model-fallback: event API unavailable; working model tracking is limited")
    }

    async function handleEvent(event: any): Promise<void> {
      if (!isRecord(event)) return

      const location = event.location
      const ownDirectory = (ctx.location as { directory?: unknown } | undefined)?.directory
      if (
        isRecord(location) &&
        typeof location.directory === "string" &&
        typeof ownDirectory === "string" &&
        location.directory !== ownDirectory
      ) {
        return
      }

      const data = event.data
      if (!isRecord(data)) return
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
      if (!sessionID) return

      switch (event.type) {
        case "session.step.started": {
          const ref = toRef(data.model)
          if (ref) workingModels.set(sessionID, ref)
          return
        }
        case "session.deleted":
          workingModels.delete(sessionID)
          return
        default:
          return
      }
    }

    return async () => {
      try {
        controller.abort()
      } catch (error) {
        console.error(`model-fallback: failed to stop event subscription: ${describeError(error)}`)
      }

      if (eventLoop) {
        try {
          await eventLoop
        } catch (error) {
          console.error(`model-fallback: event loop stopped with an error: ${describeError(error)}`)
        }
      }

      if (retryRegistration) {
        try {
          await retryRegistration.dispose?.()
        } catch (error) {
          console.error(`model-fallback: failed to dispose retry hook: ${describeError(error)}`)
        }
      }
    }
  },
})

function isModelCallFailure(error: unknown): boolean {
  if (!isRecord(error)) return false
  const type = typeof error.type === "string" ? error.type : ""
  return type.startsWith("provider.")
}

function errorType(error: unknown): string {
  if (!isRecord(error)) return "unknown"
  return typeof error.type === "string" && error.type.trim().length > 0 ? error.type.trim() : "unknown"
}

/** Human-readable failure cause used in fallback decision logs. */
function describeFailure(error: unknown, scope?: string): string {
  if (!isRecord(error)) return String(error)
  const message = typeof error.message === "string" ? error.message.trim() : ""
  const text = message.length > 200 ? `${message.slice(0, 197)}...` : message
  return `${errorType(error)}${text ? `: ${text}` : ""}${scope ? ` [scope ${scope}]` : ""}`
}

function describeCandidates(candidates: readonly FallbackCandidate[]): string {
  return candidates
    .map((candidate) => {
      const label =
        candidate.entry.kind === "model" ? candidate.display : `no model (${candidate.display})`
      return `${label} [chain ${candidate.chainIndex + 1}]`
    })
    .join(", ")
}

function toSession(value: unknown): SessionLike | undefined {
  if (!isRecord(value) || typeof value.id !== "string") return undefined
  return value as unknown as SessionLike
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null
}
