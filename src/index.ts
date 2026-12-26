/**
 * opencode-model-fallback
 *
 * Multi-chain model fallback for OpenCode V2.
 *
 * Behaviour summary:
 * - `fallbacks` is a list of chains (ordered model references).
 * - When a model call fails terminally (OpenCode has already given up retrying),
 *   the plugin finds the entry that immediately follows the failed model in
 *   every chain and switches the session tree to it.
 * - A failed model must be in a non-final position of a chain; the next entry is
 *   never skipped, so an unavailable/invalid entry blocks fallback instead of
 *   jumping past it.
 * - If the same failed model maps to more than one distinct next entry across
 *   chains/positions, the fallback is considered ambiguous and no switch occurs.
 * - Retry decisions are never modified; the retry hook only observes.
 * - The whole session tree (root + descendants) is switched, but only for
 *   sessions whose working and designated models both equal the failed model.
 * - Recently failed models are cooled down for `cooldownMs` (default 5 min).
 * - The failed session is nudged with a synthetic "continue" input so the new
 *   model takes effect on the next request.
 */

import { Plugin } from "@opencode/plugin"

import { resolveConfig, type ModelRef } from "./config.ts"
import {
  Cooldowns,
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

export default Plugin.define({
  id: "model-fallback",

  async setup(ctx) {
    const { config, warnings } = resolveConfig(ctx?.options)

    for (const warning of warnings) {
      console.error(`model-fallback: ${warning}`)
    }

    const cooldowns = new Cooldowns(config.cooldownMs)
    const workingModels = new Map<string, ModelRef>()
    const controller = new AbortController()

    let retryRegistration: Disposable | undefined
    let eventLoop: Promise<void> | undefined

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
    // Core: handle a terminal model-call failure.
    // ---------------------------------------------------------------------
    async function handleExecutionFailed(sessionID: string, error: unknown): Promise<void> {
      if (!isModelCallFailure(error) || isUserAbort(error)) return

      const now = Date.now()
      const failed = await resolveFailedModel(sessionID)
      if (!failed) {
        console.error(`model-fallback: could not determine the failed model for session ${sessionID}`)
        return
      }

      cooldowns.markFailed(failed, now)

      const resolution = resolveFallback(config.fallbacks, failed)

      if (resolution.kind === "none") return

      if (resolution.kind === "conflict") {
        console.error(
          `model-fallback: ${formatRef(failed)} has conflicting fallbacks: ${describeCandidates(resolution.candidates)}`,
        )
        return
      }

      if (resolution.kind === "invalid") {
        console.error(
          `model-fallback: the fallback for ${formatRef(failed)} is not a usable model (${describeCandidates(resolution.candidates)}); not switching`,
        )
        return
      }

      const target = resolution.ref
      if (sameRef(target, failed)) return

      const available = await listAvailable()
      if (!isAvailable(target, available)) {
        console.error(
          `model-fallback: no available fallback model for ${formatRef(failed)}; ${formatRef(target)} is unavailable`,
        )
        return
      }
      if (cooldowns.isCooling(target, now)) {
        console.error(
          `model-fallback: no available fallback model for ${formatRef(failed)}; ${formatRef(target)} is cooling down`,
        )
        return
      }

      const tree = await collectSessionTree(sessionID)
      const agentModels = await loadAgentModels()
      const switched = new Set<string>()

      const failedSessionBefore = tree.sessions.find((session) => session.id === sessionID)
      const failedDesignatedBefore = failedSessionBefore
        ? designatedModel(failedSessionBefore, agentModels)
        : undefined

      for (const session of tree.sessions) {
        if (session.time?.archived) continue

        const designated = designatedModel(session, agentModels)
        const working = workingModels.get(session.id) ?? designated
        if (!designated || !working) continue
        if (!sameRef(failed, designated) || !sameRef(failed, working)) continue

        try {
          await ctx.session.switchModel({ sessionID: session.id, model: refToModel(target) })
          switched.add(session.id)
          console.error(
            `model-fallback: switched session ${session.id} from ${formatRef(failed)} to ${formatRef(target)}`,
          )
        } catch (switchError) {
          console.error(
            `model-fallback: failed to switch session ${session.id} from ${formatRef(failed)} to ${formatRef(target)}: ${describeError(switchError)}`,
          )
        }
      }

      if (!tree.containsFailed) return
      if (!failedSessionBefore || failedSessionBefore.time?.archived) return

      const shouldContinue =
        switched.has(sessionID) ||
        (failedDesignatedBefore !== undefined && sameRef(failedDesignatedBefore, target))
      if (!shouldContinue) return

      try {
        await ctx.session.synthetic({
          sessionID,
          text: "Continue the previous task.",
          description: "Model fallback continuation",
          metadata: {
            source: "model-fallback",
            from: formatRef(failed),
            to: formatRef(target),
          },
        })
      } catch (syntheticError) {
        console.error(
          `model-fallback: failed to continue session ${sessionID} after fallback: ${describeError(syntheticError)}`,
        )
      }
    }

    async function resolveFailedModel(sessionID: string): Promise<ModelRef | undefined> {
      const tracked = workingModels.get(sessionID)
      if (tracked) return tracked

      const session = await getSession(sessionID)
      const sessionModel = toRef(session?.model)
      if (sessionModel) return sessionModel

      if (session) {
        const agentModels = await loadAgentModels()
        return designatedModel(session, agentModels)
      }
      return undefined
    }

    // ---------------------------------------------------------------------
    // Observer-only retry hook: track the working model, never change decision.
    // ---------------------------------------------------------------------
    if (typeof ctx?.session?.hook === "function") {
      try {
        const registration = await ctx.session.hook("retry", (event: any) => {
          if (!event || isUserAbort(event.error)) return
          const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
          if (!sessionID) return
          const current = toRef(event.model)
          if (current) workingModels.set(sessionID, current)
          // Intentionally do not touch event.decision.
        })
        if (registration) retryRegistration = registration
      } catch (error) {
        console.error(`model-fallback: could not register retry hook: ${describeError(error)}`)
      }
    }

    // ---------------------------------------------------------------------
    // Event subscription (terminal failures, step tracking).
    // ---------------------------------------------------------------------
    if (typeof ctx?.event?.subscribe === "function") {
      const eventTypes = [
        "session.step.started",
        "session.model.selected",
        "session.execution.failed",
        "session.execution.interrupted",
      ] as const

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
      console.error("model-fallback: event API unavailable; fallback disabled")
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
        case "session.execution.failed": {
          try {
            await handleExecutionFailed(sessionID, data.error)
          } catch (error) {
            console.error(`model-fallback: fallback handling failed: ${describeError(error)}`)
          }
          return
        }
        case "session.execution.interrupted":
        case "session.model.selected":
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
