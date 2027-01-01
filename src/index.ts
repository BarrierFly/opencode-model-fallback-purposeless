/**
 * opencode-model-fallback
 *
 * Multi-chain model fallback for OpenCode V2.
 *
 * Behaviour summary:
 * - `fallbacks` is a list of chains (ordered model references).
 * - A failed model must be in a non-final position of a chain; the next entry is
 *   never skipped, so an unavailable/invalid entry blocks fallback instead of
 *   jumping past it.
 * - If the same failed model maps to more than one distinct next entry across
 *   chains/positions, the fallback is considered ambiguous and no switch occurs.
 * - Retryable failures (`decision.retry === true`) are always left to
 *   OpenCode's native retry: the plugin does not switch, does not look at the
 *   attempt number, and leaves `event.decision` untouched.
 * - When OpenCode will not retry (`decision.retry !== true`) the plugin switches
 *   the failed agent (or the whole session tree for provider-wide failures) to
 *   the next model in the chain, sets `event.decision` to
 *   `{ retry: true, delay: 0 }`, and (when the failed session itself switched)
 *   updates `event.model` and resets `event.attempt` to the first failed attempt
 *   of the new model (2) so downstream plugins see a fresh retry budget. No
 *   synthetic "continue" message is ever sent: OpenCode retries the same step
 *   with the same context (messages/tools/system) on the new model.
 * - Failures that never reach the retry hook again, or that end an execution
 *   after OpenCode's retry budget is spent, are observed through
 *   `session.execution.failed`. For provider failures (never user aborts) the
 *   same switch logic runs reactively, updating the session model and tracking
 *   state. When the failed session was switched (or its designated model is
 *   already the target) and the session is not archived, the plugin sends a
 *   synthetic `[model-fallback] resume` message so the host starts a new
 *   execution on the new model. A `context` hook strips that trigger message
 *   from the model request; the model never sees it.
 * - A provider-wide switch moves sibling sessions too, but only the failed
 *   session gets that trigger. A sibling that had a request in flight on the
 *   old model is resumed the same way, under the same claim, when that
 *   execution fails: nothing else wakes it, so leaving it alone would strand
 *   it on a failed execution while its parent waits for a report.
 * - Failures are classified by scope. Request/context-local failures (rate
 *   limits, content filters, invalid requests/outputs, timeouts) switch only
 *   the failed agent's session. Provider-wide failures (no route, transport,
 *   auth, quota, provider-internal, unknown, ...) switch the whole session
 *   tree (root + descendants), but only for sessions whose working and
 *   designated models both equal the failed model.
 * - Fallback decisions (switches, switch failures and blocked switches) are
 *   written to stderr and also shown as a synthetic message in the failed
 *   session's transcript (`resume: false`, never resumes a turn). The context
 *   and compaction hooks hide both the reactive resume trigger and these
 *   notices, so the model never sees either.
 * - Recently failed models are cooled down for `cooldownMs` (default 5 min),
 *   but only when a switch actually happens.
 */

import { Plugin } from "@opencode/plugin"

import { resolveConfig, type ModelRef } from "./config.ts"
import {
  Cooldowns,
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

interface SessionLocation {
  directory?: string
}

interface SessionLike {
  id: string
  parentID?: string | null
  agent?: string
  model?: unknown
  metadata?: unknown
  location?: SessionLocation
  time?: SessionTime
}

interface FallbackOutcome {
  target: ModelRef
  switched: Set<string>
  failedSessionSwitched: boolean
  shouldForceRetry: boolean
}

type FallbackSource = "retry-hook" | "execution-failed"

/** Decision text rendered for stderr (full detail) and transcript (converged). */
interface DecisionText {
  stderr: string
  transcript: string
}

const SESSION_PAGE_LIMIT = 100
const MAX_SESSION_PAGES = 1000

/** Log a warning when handling one event takes longer than this. */
const SLOW_EVENT_THRESHOLD_MS = 1000

/** Raw error message limit shown in transcript notices (stderr keeps 200). */
const TRANSCRIPT_MESSAGE_LIMIT = 80

/** Metadata key and text of the synthetic message that wakes a session after a reactive switch. */
const TRIGGER_KEY = "model-fallback"
const TRIGGER_TEXT = "[model-fallback] resume"

/**
 * Cross-plugin contract with abort-confirm: `session.metadata["model-fallback"]`
 * carries `{ claim: { state: "switching" | "declined", at: epochMs } }`. Claims
 * are not cleared explicitly; a claim older than this TTL is treated as absent.
 * Changing this value must be synchronized with abort-confirm.
 */
const CLAIM_TTL_MS = 30_000

/**
 * OpenCode 2.6.x's retry hook reports the first failure of a model call as
 * attempt 2 (attempt 1 is the initial call). When the failed session switches
 * models, the event is reset to this value so downstream plugins start a fresh
 * retry budget for the new model instead of counting the old model's attempts.
 */
const FIRST_RETRY_ATTEMPT = 2

export default Plugin.define({
  id: "model-fallback",

  async setup(ctx) {
    const { config, warnings } = resolveConfig(ctx?.options)

    for (const warning of warnings) {
      console.error(`model-fallback: ${warning}`)
    }

    const cooldowns = new Cooldowns(config.cooldownMs)
    const workingModels = new Map<string, ModelRef>()
    /**
     * Sessions that were switched away from a model but have not shown any new
     * execution on the target yet (no `session.step.started` and no retry hook
     * event for another model). Failure events for the old model while this
     * entry is present belong to executions that started before the switch.
     */
    const switchedAway = new Map<string, { from: ModelRef; to: ModelRef }>()
    /** Warned decision keys per session, cleared when a new execution starts. */
    const warned = new Map<string, Set<string>>()
    /** Successful fallback hops per session, cleared when a new execution starts. */
    const hopCounts = new Map<string, number>()
    const controller = new AbortController()

    let retryRegistration: Disposable | undefined
    let contextRegistration: Disposable | undefined
    let compactionRegistration: Disposable | undefined
    let eventLoop: Promise<void> | undefined

    /**
     * Report a fallback decision once per session/model/reason/source in the
     * current execution, both to stderr (captured by the host process) and as
     * a synthetic notice in the failed session's transcript.
     */
    function warnOnce(
      source: FallbackSource,
      key: string,
      sessionID: string,
      text: DecisionText,
    ): void {
      const scopedKey = `${source}|${key}`
      let sessionKeys = warned.get(sessionID)
      if (sessionKeys?.has(scopedKey)) return
      if (!sessionKeys) {
        sessionKeys = new Set()
        warned.set(sessionID, sessionKeys)
      }
      sessionKeys.add(scopedKey)
      console.error(text.stderr)
      showInSession(sessionID, text.transcript)
    }

    /**
     * Append a notice to the session transcript without blocking the caller:
     * `session.synthetic` may not resolve until the session is drained, so it is
     * strictly fire-and-forget. Never throws and never leaves a rejected promise.
     */
    function showInSession(sessionID: string, message: string): void {
      if (typeof ctx?.session?.synthetic !== "function") return
      const logFailure = (error: unknown) => {
        console.error(
          `model-fallback: could not show fallback notice in session ${sessionID}: ${describeError(error)}`,
        )
      }
      try {
        const result = ctx.session.synthetic({
          sessionID,
          text: message,
          description: "model-fallback",
          metadata: { [TRIGGER_KEY]: { notice: true } },
          resume: false,
        })
        if (isRecord(result) && typeof (result as { then?: unknown }).then === "function") {
          void Promise.resolve(result).catch(logFailure)
        }
      } catch (error) {
        logFailure(error)
      }
    }

    /**
     * Publish a claim on the session metadata for peer plugins such as
     * abort-confirm. Read-modify-write from the loaded session snapshot; there
     * is no transaction, so a concurrent write of a different metadata key by
     * another plugin can theoretically overwrite one side. The worst case is a
     * lost claim, in which the peer falls back to showing its dialog (safe).
     * Fire-and-forget: failures only go to stderr and never block the loop.
     */
    function writeClaim(
      sessionID: string,
      session: SessionLike | undefined,
      state: "switching" | "declined",
    ): void {
      if (typeof ctx?.session?.update !== "function") return
      if (!session) return
      const existing = isRecord(session.metadata) ? session.metadata : {}
      const previous = isRecord(existing[TRIGGER_KEY]) ? existing[TRIGGER_KEY] : {}
      const metadata = {
        ...existing,
        [TRIGGER_KEY]: {
          ...previous,
          claim: { state, at: Date.now() },
        },
      }
      const logFailure = (error: unknown) => {
        console.error(
          `model-fallback: could not write fallback claim for session ${sessionID}: ${describeError(error)}`,
        )
      }
      try {
        const result = ctx.session.update({ sessionID, metadata })
        if (isRecord(result) && typeof (result as { then?: unknown }).then === "function") {
          void Promise.resolve(result).catch(logFailure)
        }
      } catch (error) {
        logFailure(error)
      }
    }

    /**
     * Start a new execution on the newly switched model by admitting a
     * synthetic trigger message. The `context` hook removes the trigger before
     * the request reaches the model.
     *
     * `session.synthetic` may wait until a busy session drains, so the call is
     * never awaited by the event handler: it is fire-and-forget, and both
     * synchronous throws and rejected promises are logged.
     */
    function resumeAfterSwitch(sessionID: string): void {
      if (controller.signal.aborted) return
      if (typeof ctx?.session?.synthetic !== "function") {
        console.error(
          `model-fallback: could not resume session ${sessionID} after model switch: session.synthetic is unavailable`,
        )
        return
      }
      const logFailure = (error: unknown) => {
        console.error(
          `model-fallback: could not resume session ${sessionID} after model switch: ${describeError(error)}`,
        )
      }
      try {
        const result = ctx.session.synthetic({
          sessionID,
          text: TRIGGER_TEXT,
          description: "model-fallback: resuming after model switch",
          metadata: { [TRIGGER_KEY]: { trigger: true } },
        })
        if (isRecord(result) && typeof (result as { then?: unknown }).then === "function") {
          void Promise.resolve(result).catch(logFailure)
        }
      } catch (error) {
        logFailure(error)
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
      const directory = locationDirectory(ctx?.location)

      while (pages < MAX_SESSION_PAGES) {
        pages += 1
        const result = await ctx.session.list({
          limit: SESSION_PAGE_LIMIT,
          order: "asc",
          ...(directory !== undefined ? { directory } : {}),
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
    // Core: switch a failed model to the next chain entry.
    // Shared by the retry hook (OpenCode will not retry) and the reactive
    // session.execution.failed path (execution already ended in failure).
    // ---------------------------------------------------------------------
    async function applyFallback(input: {
      sessionID: string
      failed: ModelRef
      error: unknown
      attempt?: number
      source: FallbackSource
    }): Promise<FallbackOutcome | undefined> {
      const { sessionID, failed, error, attempt, source } = input

      if (!isModelCallFailure(error)) {
        const failure = failureText(error)
        warnOnce(
          source,
          `ignored|${sessionID}|${formatRef(failed)}|${errorType(error)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: not switching from ${formatRef(failed)}: error ${f} is not a provider failure`,
            failure,
          ),
        )
        return undefined
      }
      if (isUserAbort(error)) {
        const failure = failureText(error)
        warnOnce(
          source,
          `abort|${sessionID}|${formatRef(failed)}|${errorType(error)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: not switching from ${formatRef(failed)}: error ${f} is a user abort`,
            failure,
          ),
        )
        return undefined
      }

      const scope = failureScope(error)
      const failure = failureText(error, scope, attempt)

      const now = Date.now()
      const resolution = resolveFallback(config.fallbacks, failed)

      if (resolution.kind === "none") {
        warnOnce(
          source,
          `none|${sessionID}|${formatRef(failed)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: not switching from ${formatRef(failed)}: no fallback model is configured after it; failure: ${f}`,
            failure,
          ),
        )
        return undefined
      }

      if (resolution.kind === "conflict") {
        warnOnce(
          source,
          `conflict|${sessionID}|${formatRef(failed)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: ${formatRef(failed)} has conflicting fallbacks: ${describeCandidates(resolution.candidates)}; not switching; failure: ${f}`,
            failure,
          ),
        )
        return undefined
      }

      if (resolution.kind === "invalid") {
        warnOnce(
          source,
          `invalid|${sessionID}|${formatRef(failed)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: the fallback for ${formatRef(failed)} is not a usable model (${describeCandidates(resolution.candidates)}); not switching; failure: ${f}`,
            failure,
          ),
        )
        return undefined
      }

      const target = resolution.ref
      if (sameRef(target, failed)) {
        warnOnce(
          source,
          `self|${sessionID}|${formatRef(failed)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: not switching from ${formatRef(failed)}: the configured fallback points to the same model; failure: ${f}`,
            failure,
          ),
        )
        return undefined
      }

      if ((hopCounts.get(sessionID) ?? 0) >= config.maxHops) {
        warnOnce(
          source,
          `maxhops|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: not switching from ${formatRef(failed)} to ${formatRef(target)}: reached maxHops (${config.maxHops}); failure: ${f}`,
            failure,
          ),
        )
        return undefined
      }

      const available = await listAvailable()
      if (!isAvailable(target, available)) {
        warnOnce(
          source,
          `unavailable|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: no available fallback model for ${formatRef(failed)}; ${formatRef(target)} is unavailable; failure: ${f}`,
            failure,
          ),
        )
        return undefined
      }
      if (cooldowns.isCooling(target, now)) {
        warnOnce(
          source,
          `cooling|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: no available fallback model for ${formatRef(failed)}; ${formatRef(target)} is cooling down; failure: ${f}`,
            failure,
          ),
        )
        return undefined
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
        if (!failedSessionBefore) return undefined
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
          switchedAway.set(session.id, { from: failed, to: target })
          // Only the failed session is known to be retried on the target now.
          // Other switched sessions may still have an execution in flight on
          // the old model; their working model is updated when a new step or
          // retry event is observed, so stale failures cannot cascade.
          if (session.id === sessionID) {
            workingModels.set(session.id, target)
            hopCounts.set(sessionID, (hopCounts.get(sessionID) ?? 0) + 1)
          }
          const message = decisionMessage(
            source,
            (f, transcript) =>
              transcript
                ? `model-fallback: switched from ${formatRef(failed)} to ${formatRef(target)}; failure: ${f}`
                : `model-fallback: switched session ${session.id} from ${formatRef(failed)} to ${formatRef(target)}; failure: ${f}`,
            failure,
          )
          console.error(message.stderr)
          if (session.id === sessionID) showInSession(sessionID, message.transcript)
        } catch (switchError) {
          const message = decisionMessage(
            source,
            (f, transcript) =>
              transcript
                ? `model-fallback: failed to switch from ${formatRef(failed)} to ${formatRef(target)}: ${describeError(switchError)}; failure: ${f}`
                : `model-fallback: failed to switch session ${session.id} from ${formatRef(failed)} to ${formatRef(target)}: ${describeError(switchError)}; failure: ${f}`,
            failure,
          )
          console.error(message.stderr)
          if (session.id === sessionID) showInSession(sessionID, message.transcript)
        }
      }

      if (switched.size === 0) {
        warnOnce(
          source,
          `noswitch|${sessionID}|${formatRef(failed)}|${formatRef(target)}`,
          sessionID,
          decisionMessage(
            source,
            (f) =>
              `model-fallback: not switching from ${formatRef(failed)} to ${formatRef(target)}: no eligible session (working and designated models must both match the failed model); failure: ${f}`,
            failure,
          ),
        )
      }

      // Only cool the failed model down once a switch really happened; native
      // retries before that must not poison the chain.
      if (switched.size > 0) cooldowns.markFailed(failed, now)

      const failedSessionSwitched = switched.has(sessionID)
      const canForceRetry =
        containsFailed && failedSessionBefore !== undefined && !failedSessionBefore.time?.archived
      const failedDesignatedIsTarget =
        failedDesignatedBefore !== undefined && sameRef(failedDesignatedBefore, target)
      const shouldForceRetry =
        canForceRetry && (failedSessionSwitched || failedDesignatedIsTarget)

      if (canForceRetry && !failedSessionSwitched && failedDesignatedIsTarget) {
        // The failed session was not switched because its designated model is
        // already the target; the forced retry will run on that target, so track
        // it as the working model too.
        workingModels.set(sessionID, target)
      }

      return { target, switched, failedSessionSwitched, shouldForceRetry }
    }

    /**
     * Determine which model a failed execution was using. The working model
     * tracked from step/retry events is authoritative; a session a global
     * fallback switched before it was ever tracked was last seen on the model
     * recorded with that switch, not on the one it designates now. Only when
     * neither is known does the session's explicit or agent-configured model
     * stand in.
     */
    async function resolveExecutionFailedModel(
      sessionID: string,
      session?: SessionLike,
    ): Promise<ModelRef | undefined> {
      const tracked = workingModels.get(sessionID)
      if (tracked) return tracked

      const pending = switchedAway.get(sessionID)
      if (pending) return pending.from

      const current = session ?? (await getSession(sessionID))
      if (!current) return undefined
      const explicit = toRef(current.model)
      if (explicit) return explicit
      if (typeof current.agent === "string") {
        const agentModels = await loadAgentModels()
        return agentModels.get(current.agent)
      }
      return undefined
    }

    /**
     * Whether a reactive failure belongs to an execution that started before
     * the session was switched off the failed model, and whose switch it was.
     *
     * - `own`: an earlier provider-wide fallback of this plugin switched the
     *   session to `to`, and no step has run on the target yet.
     * - `other`: the session's explicit or designated model differs from the
     *   failed model for some other reason (a manual switch, a plugin instance
     *   reloaded since, another plugin).
     *
     * Either way the failure must not push the already-switched session down
     * the chain again; only an own switch is this plugin's to recover from.
     */
    async function classifyStaleExecutionFailure(
      sessionID: string,
      session: SessionLike | undefined,
      failed: ModelRef,
    ): Promise<{ kind: "own"; to: ModelRef } | { kind: "other" } | undefined> {
      const pending = switchedAway.get(sessionID)
      if (pending && sameRef(pending.from, failed) && !sameRef(pending.to, failed)) {
        return { kind: "own", to: pending.to }
      }
      if (!session) return undefined
      let agentModels: ReadonlyMap<string, ModelRef> | undefined
      if (typeof session.agent === "string") agentModels = await loadAgentModels()
      const designated = designatedModel(session, agentModels ?? new Map())
      return designated !== undefined && !sameRef(designated, failed) ? { kind: "other" } : undefined
    }

    /**
     * Resume a session that an earlier provider-wide fallback switched to
     * `to` while it had a request in flight on `from`, now that the execution
     * of that request has failed. Nothing else wakes it: OpenCode does not
     * retry an execution that already failed, and the trigger sent for the
     * session whose failure caused the switch belongs to that session only.
     *
     * The session is resumed on the model it was switched to, under the same
     * claim the reactive path publishes for any resumed session, so peer
     * plugins treat it as taken over. It is left alone when it was archived or
     * moved to yet another model since the switch: then whoever did that is
     * handling it. The switch is no longer pending either way, so a repeated
     * delivery of the same failure cannot resume the session twice.
     */
    async function resumeSwitchedSession(input: {
      sessionID: string
      session: SessionLike | undefined
      from: ModelRef
      to: ModelRef
      error: unknown
      source: FallbackSource
    }): Promise<void> {
      const { sessionID, session, from, to, error, source } = input
      switchedAway.delete(sessionID)

      const current = toRef(session?.model)
      if (session === undefined || session.time?.archived) return
      if (current === undefined || !sameRef(current, to)) {
        const moved = current ? formatRef(current) : "no explicit model"
        console.error(
          `model-fallback: not resuming session ${sessionID} after the earlier switch from ${formatRef(from)} to ${formatRef(to)}: it now uses ${moved}; failure: ${failureText(error).stderr} (via ${sourceLabel(source)})`,
        )
        return
      }

      // Tell peer plugins the failure is being handled before anything is sent.
      writeClaim(sessionID, session, "switching")
      const message = decisionMessage(
        source,
        (f, transcript) =>
          transcript
            ? `model-fallback: resumed on ${formatRef(to)} after the earlier switch from ${formatRef(from)}; failure: ${f}`
            : `model-fallback: resuming session ${sessionID} on ${formatRef(to)} after the earlier switch from ${formatRef(from)}; failure: ${f}`,
        failureText(error, failureScope(error)),
      )
      console.error(message.stderr)
      showInSession(sessionID, message.transcript)
      resumeAfterSwitch(sessionID)
    }

    // ---------------------------------------------------------------------
    // Retry hook: switch only when OpenCode will not retry the failure.
    // ---------------------------------------------------------------------
    async function handleRetry(event: any): Promise<void> {
      if (!isRecord(event)) return
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
      if (!sessionID) return

      const failed = toRef(event.model)
      if (!failed) return
      const pending = switchedAway.get(sessionID)
      if (pending && sameRef(pending.from, failed) && !sameRef(pending.to, failed)) {
        // Failure of an execution that started before the session was switched;
        // leave the retry decision untouched and do not walk the chain again.
        return
      }
      if (pending) switchedAway.delete(sessionID)
      workingModels.set(sessionID, failed)

      const decision = event.decision
      // OpenCode still retries on its own: leave native retries and the
      // decision completely alone. No attempt threshold, no pre-emptive switch.
      if (isRecord(decision) && decision.retry === true) return

      const attempt =
        typeof event.attempt === "number" && Number.isFinite(event.attempt) ? event.attempt : 1
      const outcome = await applyFallback({
        sessionID,
        failed,
        error: event.error,
        attempt,
        source: "retry-hook",
      })
      if (!outcome || !outcome.shouldForceRetry) return

      if (outcome.failedSessionSwitched) {
        // `event` is a readonly-typed hook event in OpenCode's public types, but
        // at runtime it is a mutable object shared with downstream plugins. If
        // the failed session now uses another model, present that model and a
        // fresh attempt counter (first failure of a model is attempt 2) so
        // retry-limiting plugins do not apply the old model's attempt budget to
        // the new one. When only other sessions switched, leave both untouched.
        const mutable = event as { model?: unknown; attempt?: unknown }
        mutable.model = refToModel(outcome.target)
        mutable.attempt = FIRST_RETRY_ATTEMPT
      }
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
    // Context and compaction hooks: hide our own synthetic messages (resume
    // triggers and fallback notices) from model requests and compaction input.
    // ---------------------------------------------------------------------
    const stripOwnHiddenMessages = (event: any) => {
      if (!isRecord(event) || !Array.isArray(event.messages)) return
      const messages = event.messages
      if (!messages.some(isOwnHiddenMessage)) return
      event.messages = messages.filter((message: unknown) => !isOwnHiddenMessage(message))
    }
    if (typeof ctx?.session?.hook === "function") {
      try {
        const registration = await ctx.session.hook("context", stripOwnHiddenMessages)
        if (registration) contextRegistration = registration
      } catch (error) {
        console.error(`model-fallback: could not register context hook: ${describeError(error)}`)
      }
      try {
        const registration = await ctx.session.hook("compaction", stripOwnHiddenMessages)
        if (registration) compactionRegistration = registration
      } catch (error) {
        console.error(`model-fallback: could not register compaction hook: ${describeError(error)}`)
      }
    }

    // ---------------------------------------------------------------------
    // Event subscription: working-model tracking plus reactive fallback for
    // executions that already failed (retry budget spent / hook bypassed).
    // ---------------------------------------------------------------------
    if (typeof ctx?.event?.subscribe === "function") {
      const eventTypes = [
        "session.step.started",
        "session.deleted",
        "session.execution.started",
        "session.execution.failed",
      ] as const
      const subscribe = ctx.event.subscribe.bind(ctx.event)

      eventLoop = (async () => {
        let attempt = 0
        while (!controller.signal.aborted) {
          try {
            const iterator = subscribe({
              types: eventTypes,
              signal: controller.signal,
            } as any)
            for await (const event of iterator as AsyncIterable<unknown>) {
              if (controller.signal.aborted) break
              attempt = 0
              try {
                await handleEvent(event as any)
              } catch (error) {
                console.error(`model-fallback: failed to handle event: ${describeError(error)}`)
              }
            }
            if (controller.signal.aborted) break
            console.error("model-fallback: event subscription ended; resubscribing")
          } catch (error) {
            if (controller.signal.aborted) break
            const reason = describeError(error)
            console.error(
              attempt === 0
                ? `model-fallback: could not subscribe to events: ${reason}; retrying`
                : `model-fallback: event subscription stopped: ${reason}; resubscribing`,
            )
          }
          attempt += 1
          await wait(Math.min(5_000, 100 * 2 ** Math.min(attempt - 1, 6)), controller.signal)
        }
      })()
    } else {
      console.error(
        "model-fallback: event API unavailable; working-model tracking and reactive fallback are limited",
      )
    }

    async function handleEvent(event: any): Promise<void> {
      if (!isRecord(event)) return
      const startedAt = Date.now()
      try {
        await processEvent(event)
      } finally {
        const elapsed = Date.now() - startedAt
        if (elapsed > SLOW_EVENT_THRESHOLD_MS) {
          const type = typeof event.type === "string" ? event.type : "unknown"
          const data = isRecord(event.data) ? event.data : undefined
          const sessionID = typeof data?.sessionID === "string" ? data.sessionID : "unknown"
          console.error(
            `model-fallback: slow event handling for ${type} (session ${sessionID}): ${elapsed}ms`,
          )
        }
      }
    }

    async function processEvent(event: any): Promise<void> {
      if (
        event.type !== "session.step.started" &&
        event.type !== "session.deleted" &&
        event.type !== "session.execution.started" &&
        event.type !== "session.execution.failed"
      ) {
        return
      }

      const data = event.data
      if (!isRecord(data)) return
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
      if (!sessionID) return

      // The event stream is shared by every plugin instance (one per
      // Location). Only the instance owning the event's directory may act.
      let sessionPromise: Promise<SessionLike | undefined> | undefined
      const loadSession = (): Promise<SessionLike | undefined> => {
        if (!sessionPromise) sessionPromise = getSession(sessionID)
        return sessionPromise
      }

      const ownDirectory = locationDirectory(ctx?.location)
      const eventDirectory = locationDirectory(event.location)
      if (eventDirectory !== undefined) {
        if (ownDirectory !== undefined && !directoriesEqual(eventDirectory, ownDirectory)) return
      } else {
        // `session.execution.failed` (and some other session events) carry no
        // location; resolve the session's own location instead.
        const session = await loadSession()
        const sessionDirectory = locationDirectory(session?.location)
        if (
          ownDirectory !== undefined &&
          sessionDirectory !== undefined &&
          !directoriesEqual(sessionDirectory, ownDirectory)
        ) {
          return
        }
        // Without a known session we cannot prove ownership; only the purely
        // local cleanup of `session.deleted` is still safe to apply.
        if (!session && event.type !== "session.deleted") return
      }

      switch (event.type) {
        case "session.step.started": {
          const ref = toRef(data.model)
          if (ref) workingModels.set(sessionID, ref)
          const pending = switchedAway.get(sessionID)
          if (pending && (!ref || !sameRef(ref, pending.from))) switchedAway.delete(sessionID)
          return
        }
        case "session.execution.started":
          warned.delete(sessionID)
          hopCounts.delete(sessionID)
          return
        case "session.deleted":
          workingModels.delete(sessionID)
          switchedAway.delete(sessionID)
          warned.delete(sessionID)
          hopCounts.delete(sessionID)
          return
        case "session.execution.failed": {
          const source: FallbackSource = "execution-failed"
          const error = data.error
          // Normal tool/permission/etc. failures end an execution too; only
          // provider failures (and never user aborts) participate in fallback.
          if (!isModelCallFailure(error) || isUserAbort(error)) return

          const session = await loadSession()
          const failed = await resolveExecutionFailedModel(sessionID, session)
          if (!failed) {
            const failure = failureText(error, failureScope(error))
            warnOnce(
              source,
              `nomodel|${sessionID}|${errorType(error)}`,
              sessionID,
              decisionMessage(
                source,
                (f, transcript) =>
                  transcript
                    ? `model-fallback: not switching after a failed execution: no working or designated model is known; failure: ${f}`
                    : `model-fallback: not switching session ${sessionID} after a failed execution: no working or designated model is known; failure: ${f}`,
                failure,
              ),
            )
            return
          }

          // A failure from an execution that started before an earlier switch
          // must not push the already-switched session down the chain again.
          const stale = await classifyStaleExecutionFailure(sessionID, session, failed)
          if (stale?.kind === "other") return
          if (stale?.kind === "own") {
            await resumeSwitchedSession({ sessionID, session, from: failed, to: stale.to, error, source })
            return
          }

          // Tell peer plugins that a fallback decision is in flight before any
          // work is done, so they can hold their dialog meanwhile.
          writeClaim(sessionID, session, "switching")

          // The execution has already ended, so there is no retry decision to
          // set. When the failed session was switched (or already designates
          // the target) and is not archived, wake it with a hidden synthetic
          // trigger so the failed step continues on the new model without the
          // user having to confirm anything.
          const outcome = await applyFallback({ sessionID, failed, error, source })
          const continueOnTarget =
            outcome !== undefined && (outcome.failedSessionSwitched || outcome.shouldForceRetry)
          writeClaim(sessionID, session, continueOnTarget ? "switching" : "declined")
          if (!outcome || !outcome.shouldForceRetry) return
          if (session?.time?.archived) return
          resumeAfterSwitch(sessionID)
          return
        }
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

      if (contextRegistration) {
        try {
          await contextRegistration.dispose?.()
        } catch (error) {
          console.error(`model-fallback: failed to dispose context hook: ${describeError(error)}`)
        }
      }

      if (compactionRegistration) {
        try {
          await compactionRegistration.dispose?.()
        } catch (error) {
          console.error(`model-fallback: failed to dispose compaction hook: ${describeError(error)}`)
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
function describeFailure(error: unknown, scope?: string, messageLimit = 200): string {
  if (!isRecord(error)) return truncateText(String(error), messageLimit)
  const message = typeof error.message === "string" ? error.message.trim() : ""
  const text = truncateText(message, messageLimit)
  return `${errorType(error)}${text ? `: ${text}` : ""}${scope ? ` [scope ${scope}]` : ""}`
}

function truncateText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text
}

function failureText(error: unknown, scope?: string, attempt?: number): DecisionText {
  const attemptSuffix = attempt === undefined ? "" : ` (attempt ${attempt})`
  return {
    stderr: `${describeFailure(error, scope)}${attemptSuffix}`,
    transcript: `${describeFailure(error, scope, TRANSCRIPT_MESSAGE_LIMIT)}${attemptSuffix}`,
  }
}

function sourceLabel(source: FallbackSource): string {
  return source === "retry-hook" ? "retry hook" : "execution.failed"
}

function decisionMessage(
  source: FallbackSource,
  render: (failure: string, transcript: boolean) => string,
  failure: DecisionText,
): DecisionText {
  const suffix = ` (via ${sourceLabel(source)})`
  return {
    stderr: `${render(failure.stderr, false)}${suffix}`,
    transcript: `${render(failure.transcript, true)}${suffix}`,
  }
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

function locationDirectory(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.directory !== "string") return undefined
  return value.directory
}

/**
 * Normalize a Location directory for comparison: Windows paths (drive-letter
 * or UNC) and all paths on Windows are compared case-insensitively, with
 * backslashes folded to slashes and trailing separators removed.
 */
export function normalizeDirectory(directory: string): string {
  let normalized = directory.trim().replace(/\\/g, "/")
  const unc = normalized.startsWith("//")
  normalized = normalized.replace(/\/{2,}/g, "/")
  if (unc) normalized = `/${normalized}`
  if (/^[a-zA-Z]:(?:\/+)?$/.test(normalized)) {
    normalized = `${normalized.slice(0, 2)}/`
  } else {
    while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1)
  }
  const windowsPath =
    process.platform === "win32" || /^[a-zA-Z]:/.test(normalized) || normalized.startsWith("//")
  return windowsPath ? normalized.toLowerCase() : normalized
}

function directoriesEqual(a: string, b: string): boolean {
  return normalizeDirectory(a) === normalizeDirectory(b)
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Sleeps for `ms`, resolving early when the signal aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    let timer: ReturnType<typeof setTimeout>
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null
}

/**
 * Whether a request message is one of this plugin's synthetic messages: a
 * resume trigger or a fallback decision notice. Neither belongs in model or
 * compaction input.
 */
function isOwnHiddenMessage(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.metadata)) return false
  const marker = value.metadata[TRIGGER_KEY]
  return isRecord(marker) && (marker.trigger === true || marker.notice === true)
}
