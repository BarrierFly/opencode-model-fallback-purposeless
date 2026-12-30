/**
 * Configuration parsing and validation for opencode-model-fallback.
 *
 * Every input coming from `ctx.options` is treated as untrusted data: fields
 * are narrowed explicitly and malformed values are reported with a warning
 * instead of crashing the plugin.
 */

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/**
 * Reserved markers that mean "no model". They can be used as the next entry of
 * a chain to deliberately stop a fallback at that position.
 */
export const INVALID_MODEL_MARKERS = ["", "null", "fail", "break"] as const

/**
 * Returns true when `value` is a reserved "no model" marker. Comparison is
 * case-insensitive and ignores surrounding whitespace; blank strings count as
 * the empty marker.
 */
export function isInvalidModelMarker(value: unknown): boolean {
  if (typeof value !== "string") return false
  const normalized = value.trim().toLowerCase()
  return (INVALID_MODEL_MARKERS as readonly string[]).includes(normalized)
}

/**
 * A parsed entry in a fallback chain. `invalid` entries are kept (rather than
 * dropped) so a malformed next entry blocks fallback instead of silently
 * jumping to the entry after it.
 */
export type ChainEntry =
  | { kind: "model"; ref: ModelRef }
  | { kind: "invalid"; raw: string }

export type FallbackChain = ChainEntry[]

export interface FallbackConfig {
  fallbacks: FallbackChain[]
  cooldownMs: number
  maxHops: number
}

export interface ConfigResult {
  config: FallbackConfig
  warnings: string[]
}

export const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000
export const DEFAULT_MAX_HOPS = 20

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

export function resolveConfig(raw: unknown): ConfigResult {
  const options = isRecord(raw) ? raw : {}
  const warnings: string[] = []

  const fallbacks = resolveFallbacks(options.fallbacks, warnings)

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

  let maxHops = DEFAULT_MAX_HOPS
  if (options.maxHops !== undefined) {
    if (
      typeof options.maxHops === "number" &&
      Number.isInteger(options.maxHops) &&
      options.maxHops > 0
    ) {
      maxHops = options.maxHops
    } else {
      warnings.push(`maxHops must be a positive integer; using ${DEFAULT_MAX_HOPS}`)
    }
  }

  return {
    config: {
      fallbacks,
      cooldownMs,
      maxHops,
    },
    warnings,
  }
}

function resolveFallbacks(input: unknown, warnings: string[]): FallbackChain[] {
  if (input === undefined) {
    warnings.push("no fallbacks configured; fallback disabled")
    return []
  }
  if (!Array.isArray(input)) {
    warnings.push("fallbacks must be an array of model chains; fallback disabled")
    return []
  }
  if (input.length === 0) {
    warnings.push("fallbacks is empty; fallback disabled")
    return []
  }

  // Backwards-compatible shorthand: a flat array of strings is a single chain.
  if (input.every((item) => typeof item === "string")) {
    const chain = parseChain(input, 0, warnings)
    return chain.length > 0 ? [chain] : []
  }

  const fallbacks: FallbackChain[] = []
  input.forEach((rawChain, index) => {
    if (!Array.isArray(rawChain)) {
      warnings.push(`fallbacks[${index}] must be an array of model references; ignored`)
      return
    }
    const chain = parseChain(rawChain, index, warnings)
    if (chain.length === 0) {
      warnings.push(`fallbacks[${index}] is empty; ignored`)
      return
    }
    fallbacks.push(chain)
  })
  return fallbacks
}

function parseChain(input: readonly unknown[], chainIndex: number, warnings: string[]): FallbackChain {
  const chain: FallbackChain = []
  for (const item of input) {
    if (typeof item !== "string") {
      const raw = item === undefined ? "undefined" : JSON.stringify(item)
      warnings.push(
        `fallbacks[${chainIndex}] has a non-string entry ${raw}; it will block fallback`,
      )
      chain.push({ kind: "invalid", raw })
      continue
    }

    const raw = item.trim()
    if (isInvalidModelMarker(raw)) {
      chain.push({ kind: "invalid", raw })
      continue
    }

    const ref = parseModelRef(raw)
    if (!ref) {
      warnings.push(
        `fallbacks[${chainIndex}] has an invalid model reference "${item}"; it will block fallback`,
      )
      chain.push({ kind: "invalid", raw })
      continue
    }

    chain.push({ kind: "model", ref })
  }
  return chain
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
