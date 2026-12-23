/**
 * Configuration parsing and validation for opencode-model-fallback.
 *
 * Every input coming from `ctx.options` is treated as untrusted data: fields
 * are narrowed explicitly and invalid entries are skipped with a warning rather
 * than crashing the plugin.
 */

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface Tier {
  name: string
  models: string[]
}

export interface ChainEntry {
  ref: ModelRef
  tier: string
}

export interface PromptRule {
  purpose: string
  pattern: string
  flags: string
  regex: RegExp
}

export interface FallbackConfig {
  defaultChain: ChainEntry[]
  purposes: Map<string, ChainEntry[]>
  agentPurposes: Map<string, string>
  promptRules: PromptRule[]
  defaultPurpose: string | undefined
  cooldownMs: number
}

export interface ConfigResult {
  config: FallbackConfig
  warnings: string[]
}

export const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000
export const DEFAULT_TIER_NAME = "default"

/**
 * Built-in chain used when no `tiers` / `models` option is supplied.
 * Edit your own config to point at the models your providers expose.
 */
export const DEFAULT_TIERS: Tier[] = [
  {
    name: "strong-free",
    models: [
      "opencode/deepseek-v4.1-flash-free",
      "opencode/muse-ember-1.1-free",
      "opencode/subq-savant-1.4-free",
      "opencode/nemotron-3.5-super-vl-free",
      "opencode/hy4-flash-free",
      "opencode/flint-v1.1-free",
    ],
  },
  {
    name: "light-free",
    models: [
      "opencode/iceman-free",
      "opencode/mimo-v2.6-flash-free",
      "opencode/nemotron-3.5-lightning-free",
      "opencode/big-pickle",
    ],
  },
]

/**
 * Parse a model reference such as `provider/model`, `provider/model#variant`,
 * or `provider/some/nested-model#high`.
 */
export function parseModelRef(value: unknown): ModelRef | undefined {
  if (typeof value !== "string") return undefined
  const input = value.trim()
  const slash = input.indexOf("/")
  if (slash <= 0) return undefined

  const hash = input.indexOf("#", slash + 1)
  const id = input.slice(slash + 1, hash === -1 ? undefined : hash).trim()
  const variant = hash === -1 ? undefined : input.slice(hash + 1).trim()

  if (!id || variant === "") return undefined

  return {
    providerID: input.slice(0, slash).trim(),
    id,
    ...(variant ? { variant } : {}),
  }
}

/**
 * Normalize a chain definition into ordered entries.
 *
 * Accepted shapes:
 * - `["provider/model", "provider/model#variant"]`
 * - `[{ "name": "flagship", "models": ["provider/model"] }]`
 * - a mix of both
 */
export function normalizeChain(input: unknown, fallbackTierName: string, warnings?: string[]): ChainEntry[] {
  if (!Array.isArray(input)) {
    if (input !== undefined && warnings) warnings.push(`expected an array of models, got ${typeof input}`)
    return []
  }

  const entries: ChainEntry[] = []
  for (const item of input) {
    if (typeof item === "string") {
      const ref = parseModelRef(item)
      if (ref) {
        entries.push({ ref, tier: fallbackTierName })
      } else if (warnings) {
        warnings.push(`ignored invalid model reference "${item}"`)
      }
      continue
    }

    if (isRecord(item) && Array.isArray(item.models)) {
      const name =
        typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : fallbackTierName
      for (const model of item.models) {
        const ref = parseModelRef(model)
        if (ref) {
          entries.push({ ref, tier: name })
        } else if (warnings) {
          warnings.push(`ignored invalid model reference ${JSON.stringify(model)} in tier "${name}"`)
        }
      }
    } else if (warnings) {
      warnings.push(`ignored invalid chain entry ${JSON.stringify(item)}`)
    }
  }
  return entries
}

export function resolveConfig(raw: unknown): ConfigResult {
  const options = isRecord(raw) ? raw : {}
  const warnings: string[] = []

  const defaultChain = resolveDefaultChain(options, warnings)
  const purposes = resolvePurposes(options.purposes, warnings)
  const agentPurposes = resolveAgentPurposes(options.agentPurposes, warnings)
  const promptRules = resolvePromptRules(options.promptRules, purposes, warnings)

  let defaultPurpose: string | undefined
  if (typeof options.defaultPurpose === "string" && options.defaultPurpose.trim().length > 0) {
    defaultPurpose = options.defaultPurpose.trim().toLowerCase()
    if (!purposes.has(defaultPurpose)) {
      warnings.push(
        `defaultPurpose "${defaultPurpose}" has no entry in purposes; the default chain will be used instead`,
      )
    }
  }

  let cooldownMs = DEFAULT_COOLDOWN_MS
  if (options.cooldownMs !== undefined) {
    if (
      typeof options.cooldownMs === "number" &&
      Number.isFinite(options.cooldownMs) &&
      options.cooldownMs >= 0
    ) {
      cooldownMs = options.cooldownMs
    } else {
      warnings.push(`cooldownMs must be a non-negative number; using ${DEFAULT_COOLDOWN_MS}ms`)
    }
  }

  return {
    config: {
      defaultChain,
      purposes,
      agentPurposes,
      promptRules,
      defaultPurpose,
      cooldownMs,
    },
    warnings,
  }
}

function resolveDefaultChain(options: Record<string, unknown>, warnings: string[]): ChainEntry[] {
  if (Array.isArray(options.models)) {
    if (options.models.length === 0) warnings.push("models is empty; no fallback will be performed")
    return normalizeChain(options.models, DEFAULT_TIER_NAME, warnings)
  }

  if (options.tiers !== undefined) {
    const chain = normalizeChain(options.tiers, DEFAULT_TIER_NAME, warnings)
    if (chain.length === 0) warnings.push("tiers did not contain any valid models; no fallback will be performed")
    return chain
  }

  return normalizeChain(DEFAULT_TIERS, DEFAULT_TIER_NAME)
}

function resolvePurposes(input: unknown, warnings: string[]): Map<string, ChainEntry[]> {
  const purposes = new Map<string, ChainEntry[]>()
  if (input === undefined) return purposes
  if (!isRecord(input)) {
    warnings.push("purposes must be an object mapping purpose names to model arrays")
    return purposes
  }

  for (const [rawName, rawChain] of Object.entries(input)) {
    const name = rawName.trim().toLowerCase()
    if (!name) {
      warnings.push("ignored a purpose with an empty name")
      continue
    }
    const chain = normalizeChain(rawChain, name, warnings)
    if (chain.length === 0) {
      warnings.push(`purpose "${name}" has no valid models and was ignored`)
      continue
    }
    purposes.set(name, chain)
  }
  return purposes
}

function resolveAgentPurposes(input: unknown, warnings: string[]): Map<string, string> {
  const agentPurposes = new Map<string, string>()
  if (input === undefined) return agentPurposes
  if (!isRecord(input)) {
    warnings.push("agentPurposes must be an object mapping agent IDs to purpose names")
    return agentPurposes
  }

  for (const [rawAgent, rawPurpose] of Object.entries(input)) {
    const agent = rawAgent.trim()
    if (!agent) {
      warnings.push("ignored an agentPurposes entry with an empty agent ID")
      continue
    }
    if (typeof rawPurpose !== "string" || rawPurpose.trim().length === 0) {
      warnings.push(`agentPurposes["${agent}"] must be a non-empty purpose name`)
      continue
    }
    agentPurposes.set(agent, rawPurpose.trim().toLowerCase())
  }
  return agentPurposes
}

function resolvePromptRules(
  input: unknown,
  purposes: ReadonlyMap<string, ChainEntry[]>,
  warnings: string[],
): PromptRule[] {
  const rules: PromptRule[] = []
  if (input === undefined) return rules
  if (!Array.isArray(input)) {
    warnings.push("promptRules must be an array")
    return rules
  }

  input.forEach((rawRule, index) => {
    if (
      !isRecord(rawRule) ||
      typeof rawRule.purpose !== "string" ||
      rawRule.purpose.trim().length === 0 ||
      typeof rawRule.pattern !== "string" ||
      rawRule.pattern.length === 0
    ) {
      warnings.push(`promptRules[${index}] must have a non-empty purpose and pattern`)
      return
    }

    const purpose = rawRule.purpose.trim().toLowerCase()
    if (!purposes.has(purpose)) {
      warnings.push(`promptRules[${index}] references unknown purpose "${purpose}"`)
      return
    }

    const rawFlags = typeof rawRule.flags === "string" ? rawRule.flags : ""
    // Strip stateful flags: a shared RegExp with g/y would randomly skip matches.
    const flags = rawFlags.replace(/[gy]/g, "")

    try {
      const regex = new RegExp(rawRule.pattern, flags)
      rules.push({ purpose, pattern: rawRule.pattern, flags, regex })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      warnings.push(`promptRules[${index}] has an invalid pattern: ${reason}`)
    }
  })

  return rules
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
