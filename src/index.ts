/**
 * opencode-model-fallback
 *
 * Tiered, purpose-aware model fallback for OpenCode V2.
 *
 * Behaviour summary:
 * - Models are tried in chain order. When the current model fails, the session
 *   switches to the next available model after it and retries immediately.
 * - The user's manual choice is respected: a model outside the active chain is
 *   never overridden, and an in-chain choice continues below that model.
 * - Purposes let you assign different chains to different kinds of work. The
 *   active purpose is resolved in this order:
 *     1. `/model-purpose <name>` (sticky for the session)
 *     2. promptRules match against the latest user prompt
 *     3. agentPurposes mapping for the agent issuing the request
 *     4. defaultPurpose
 *     5. the default tiers chain
 * - `/model-purpose <name>` also switches the session to the first available
 *   model of that purpose's chain.
 * - Disabled/unavailable models and missing variants are skipped.
 * - Recently failed models are cooled down for `cooldownMs` (default 5 min).
 * - User aborts never trigger a switch.
 */

import { Plugin } from "@opencode/plugin"

import {
  resolveConfig,
  type ChainEntry,
  type FallbackConfig,
  type PromptRule,
} from "./config.ts"
import {
  Cooldowns,
  firstAvailableEntry,
  formatRef,
  isUserAbort,
  matches,
  pickNextEntry,
  refToModel,
  toRef,
} from "./fallback.ts"

interface Disposable {
  dispose?: () => unknown
}

export default Plugin.define({
  id: "model-fallback",

  async setup(ctx) {
    const { config, warnings } = resolveConfig(ctx?.options)

    for (const warning of warnings) {
      console.error(`model-fallback: ${warning}`)
    }

    const cooldowns = new Cooldowns(config.cooldownMs)
    const stickyPurpose = new Map<string, string>()
    const promptPurpose = new Map<string, string>()
    const registrations: Disposable[] = []

    function chainFor(purpose: string | undefined): ChainEntry[] {
      if (purpose) {
        const chain = config.purposes.get(purpose)
        if (chain) return chain
      }
      return config.defaultChain
    }

    function resolvePurpose(
      sessionID: string,
      agent: string | undefined,
    ): { purpose: string | undefined; chain: ChainEntry[] } {
      const sticky = stickyPurpose.get(sessionID)
      if (sticky) return { purpose: sticky, chain: chainFor(sticky) }

      const prompted = promptPurpose.get(sessionID)
      if (prompted) return { purpose: prompted, chain: chainFor(prompted) }

      if (agent) {
        const mapped =
          config.agentPurposes.get(agent) ?? config.agentPurposes.get(agent.toLowerCase())
        if (mapped) return { purpose: mapped, chain: chainFor(mapped) }
      }

      if (config.defaultPurpose) {
        return { purpose: config.defaultPurpose, chain: chainFor(config.defaultPurpose) }
      }

      return { purpose: undefined, chain: chainFor(undefined) }
    }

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

    async function notify(sessionID: string, text: string): Promise<void> {
      try {
        await ctx.session.synthetic({ sessionID, text })
      } catch (error) {
        console.error(`model-fallback: ${text} (synthetic notice failed: ${describeError(error)})`)
      }
    }

    // ---------------------------------------------------------------------
    // Core hook: switch models on provider/retry failures.
    // ---------------------------------------------------------------------
    const retryRegistration = await ctx.session.hook("retry", async (event: any) => {
      if (!event || isUserAbort(event.error)) return

      const current = toRef(event.model)
      if (!current) return

      const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
      const agent = typeof event.agent === "string" ? event.agent : undefined
      const { purpose, chain } = resolvePurpose(sessionID, agent)

      // User picked a model outside the active chain: never override it.
      const index = chain.findIndex((entry) => matches(entry.ref, current))
      if (index === -1) return

      const now = Date.now()
      cooldowns.markFailed(current, now)

      const available = await listAvailable()
      const next = pickNextEntry(chain, current, available, cooldowns, now)
      if (!next) return

      const target = refToModel(next.ref)
      try {
        await ctx.session.switchModel({ sessionID: event.sessionID, model: target })
      } catch (error) {
        console.error(
          `model-fallback: failed to switch ${formatRef(current)} -> ${formatRef(target)}: ${describeError(error)}`,
        )
        return
      }

      event.decision = { retry: true, delay: 0 }
      console.error(
        `model-fallback: ${formatRef(current)} failed (${event.error?.message ?? "unknown error"}), ` +
          `switching to ${formatRef(target)} [${next.tier}${purpose ? `, purpose=${purpose}` : ""}]`,
      )
    })
    if (retryRegistration) registrations.push(retryRegistration)

    // ---------------------------------------------------------------------
    // Optional: infer a purpose from the latest user prompt.
    // ---------------------------------------------------------------------
    if (config.promptRules.length > 0 && typeof ctx?.session?.hook === "function") {
      try {
        const promptRegistration = await ctx.session.hook("prompt", (event: any) => {
          const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
          if (!sessionID) return

          const text = typeof event?.prompt?.text === "string" ? event.prompt.text : ""
          const purpose = matchPromptPurpose(config.promptRules, text)
          if (purpose) promptPurpose.set(sessionID, purpose)
          else promptPurpose.delete(sessionID)
        })
        if (promptRegistration) registrations.push(promptRegistration)
      } catch (error) {
        console.error(`model-fallback: prompt rules disabled: ${describeError(error)}`)
      }
    }

    // ---------------------------------------------------------------------
    // Optional: `/model-purpose <name|reset>` command.
    // ---------------------------------------------------------------------
    if (typeof ctx?.command?.transform === "function") {
      try {
        const commandRegistration = await ctx.command.transform((editor: any) => {
          editor.add({
            name: "model-purpose",
            description:
              "Choose the active model fallback purpose for this session (usage: /model-purpose <purpose>, or /model-purpose reset)",
            execute: async (invocation: any) => {
              const sessionID = typeof invocation?.sessionID === "string" ? invocation.sessionID : ""
              if (!sessionID) return

              const rawArgs = String(invocation?.prompt?.text ?? "").trim()
              const arg = (rawArgs.split(/\s+/)[0] ?? "").toLowerCase()
              const names = [...config.purposes.keys()]

              if (!arg) {
                await notify(
                  sessionID,
                  `Available purposes: ${names.join(", ") || "(none configured)"}. ` +
                    `Use /model-purpose <purpose> or /model-purpose reset.`,
                )
                return
              }

              if (arg === "reset" || arg === "auto") {
                stickyPurpose.delete(sessionID)
                promptPurpose.delete(sessionID)
                await notify(sessionID, "Model fallback purpose reset to automatic.")
                return
              }

              const chain = config.purposes.get(arg)
              if (!chain) {
                await notify(
                  sessionID,
                  `Unknown purpose "${arg}". Available purposes: ${names.join(", ") || "(none configured)"}.`,
                )
                return
              }

              stickyPurpose.set(sessionID, arg)
              const available = await listAvailable()
              const first = firstAvailableEntry(chain, available)

              if (!first) {
                await notify(
                  sessionID,
                  `Model purpose set to "${arg}", but no model in its chain is currently available.`,
                )
                return
              }

              try {
                await ctx.session.switchModel({ sessionID, model: refToModel(first.ref) })
                await notify(
                  sessionID,
                  `Model purpose set to "${arg}" and switched to ${formatRef(first.ref)} [${first.tier}].`,
                )
              } catch (error) {
                await notify(
                  sessionID,
                  `Model purpose set to "${arg}", but switching to ${formatRef(first.ref)} failed: ${describeError(error)}`,
                )
              }
            },
          })
        })
        if (commandRegistration) registrations.push(commandRegistration)
      } catch (error) {
        console.error(`model-fallback: /model-purpose command disabled: ${describeError(error)}`)
      }
    }

    return async () => {
      const results = await Promise.allSettled(
        registrations.map((registration) => Promise.resolve(registration.dispose?.())),
      )
      for (const result of results) {
        if (result.status === "rejected") {
          console.error(`model-fallback: cleanup failed: ${describeError(result.reason)}`)
        }
      }
    }
  },
})

function matchPromptPurpose(rules: readonly PromptRule[], text: string): string | undefined {
  for (const rule of rules) {
    rule.regex.lastIndex = 0
    if (rule.regex.test(text)) return rule.purpose
  }
  return undefined
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
