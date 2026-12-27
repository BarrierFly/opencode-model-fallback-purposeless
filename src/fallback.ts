/**
 * Pure fallback engine helpers: model matching, availability, fallback
 * resolution, cooldowns and abort detection. No OpenCode runtime APIs are
 * imported here so the logic can be unit tested in plain Node.
 */

import type { ChainEntry, FallbackChain, ModelRef } from "./config.ts"

export function matches(ref: ModelRef, model: ModelRef): boolean {
  return (
    ref.providerID === model.providerID &&
    ref.id === model.id &&
    (!ref.variant || (ref.variant ?? "default") === (model.variant ?? "default"))
  )
}

/**
 * Exact reference identity, including the variant. An unset variant and the
 * explicit `"default"` variant are the same selection, matching OpenCode.
 */
export function sameRef(a: ModelRef, b: ModelRef): boolean {
  return (
    a.providerID === b.providerID &&
    a.id === b.id &&
    (a.variant ?? "default") === (b.variant ?? "default")
  )
}

export function toRef(model: unknown): ModelRef | undefined {
  if (!isRecord(model)) return undefined
  if (typeof model.providerID !== "string" || typeof model.id !== "string") return undefined

  const variant = typeof model.variant === "string" && model.variant.length > 0 ? model.variant : undefined
  return {
    providerID: model.providerID,
    id: model.id,
    ...(variant ? { variant } : {}),
  }
}

export function refToModel(ref: ModelRef): ModelRef {
  return {
    providerID: ref.providerID,
    id: ref.id,
    ...(ref.variant ? { variant: ref.variant } : {}),
  }
}

export function modelKey(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`
}

export function formatRef(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`
}

/**
 * A model is available when OpenCode lists it, it is not explicitly disabled,
 * and — when the chain pins a variant — that variant exists on the model.
 */
export function isAvailable(ref: ModelRef, available: readonly unknown[]): boolean {
  const model = available.find((item) => {
    const candidate = toRef(item)
    return candidate !== undefined && candidate.providerID === ref.providerID && candidate.id === ref.id
  })
  if (!isRecord(model)) return false
  if (model.enabled === false) return false
  if (!ref.variant || ref.variant === "default") return true

  const variants = Array.isArray(model.variants) ? model.variants : []
  return variants.some((variant) => {
    if (typeof variant === "string") return variant === ref.variant
    return isRecord(variant) && variant.id === ref.variant
  })
}

export interface FallbackCandidate {
  /** Zero-based index of the chain that produced this candidate. */
  chainIndex: number
  /** Index of the failed model inside its chain. */
  position: number
  /** The entry that immediately follows the failed model. */
  entry: ChainEntry
  /** Human-readable text used in warnings. */
  display: string
}

export type ResolveFallbackResult =
  | { kind: "none" }
  | { kind: "invalid"; candidates: FallbackCandidate[] }
  | { kind: "conflict"; candidates: FallbackCandidate[] }
  | { kind: "model"; ref: ModelRef; candidates: FallbackCandidate[] }

/**
 * Resolve the next model for `failed` across all chains.
 *
 * Only non-final occurrences of `failed` in a chain contribute a candidate:
 * the entry immediately after the occurrence. Candidates are de-duplicated;
 * every invalid entry collapses into a single "no model" candidate, so an
 * invalid entry conflicts with any valid model but not with other invalid
 * entries. More than one distinct candidate is a conflict.
 */
export function resolveFallback(
  fallbacks: readonly FallbackChain[],
  failed: ModelRef,
): ResolveFallbackResult {
  const candidates: FallbackCandidate[] = []

  fallbacks.forEach((chain, chainIndex) => {
    for (let position = 0; position < chain.length - 1; position += 1) {
      const entry = chain[position]
      if (!entry || entry.kind !== "model") continue
      if (!matches(entry.ref, failed)) continue

      const next = chain[position + 1]
      if (!next) continue
      candidates.push({
        chainIndex,
        position,
        entry: next,
        display: entryDisplay(next),
      })
    }
  })

  if (candidates.length === 0) return { kind: "none" }

  const unique = new Map<string, FallbackCandidate>()
  for (const candidate of candidates) {
    const key = candidate.entry.kind === "model" ? `model:${candidateKey(candidate.entry.ref)}` : "no-model"
    if (!unique.has(key)) unique.set(key, candidate)
  }

  if (unique.size > 1) return { kind: "conflict", candidates }

  const [only] = unique.values()
  if (!only || only.entry.kind === "invalid") return { kind: "invalid", candidates }
  return { kind: "model", ref: only.entry.ref, candidates }
}

/**
 * Maximum number of fallback steps the `retry` hook can hand out. OpenCode
 * 2.6.x retries a failed model call at most 10 times (hook attempts 2..11), so
 * each remaining fallback model needs one reserved retry slot.
 */
export const MAX_FALLBACK_SLOTS = 10

/**
 * Number of usable fallback steps that follow `failed` across all chains.
 *
 * Starting from `failed`, repeatedly resolve the next model and keep walking
 * while the resolution yields a different, not-yet-seen model. Conflicts,
 * invalid markers, final positions and self-references all stop the walk.
 * The result is capped at `max` steps.
 */
export function fallbackDepth(
  fallbacks: readonly FallbackChain[],
  failed: ModelRef,
  max: number = MAX_FALLBACK_SLOTS,
): number {
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0
  const seen = new Set<string>([candidateKey(failed)])
  let current = failed
  let depth = 0

  while (depth < limit) {
    const resolution = resolveFallback(fallbacks, current)
    if (resolution.kind !== "model") break
    if (sameRef(resolution.ref, current)) break
    const key = candidateKey(resolution.ref)
    if (seen.has(key)) break
    seen.add(key)
    current = resolution.ref
    depth += 1
  }

  return depth
}

function candidateKey(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}#${ref.variant ?? "default"}`
}

function entryDisplay(entry: ChainEntry): string {
  if (entry.kind === "model") return formatRef(entry.ref)
  return JSON.stringify(entry.raw)
}

export class Cooldowns {
  ttlMs: number
  until: Map<string, number>

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs
    this.until = new Map<string, number>()
  }

  markFailed(ref: ModelRef, now: number = Date.now()): void {
    if (this.ttlMs <= 0) return
    this.until.set(modelKey(ref), now + this.ttlMs)
  }

  isCooling(ref: ModelRef, now: number = Date.now()): boolean {
    if (this.ttlMs <= 0) return false
    const expiry = this.until.get(modelKey(ref))
    return expiry !== undefined && expiry > now
  }

  clear(): void {
    this.until.clear()
  }
}

export type FailureScope = "local" | "global"

/**
 * Provider failures that are confined to the current request, context or
 * agent. They do not prove that the provider/model is unusable for other
 * agents, so only the failed session should switch models.
 *
 * Everything else is treated as a provider-wide failure and switches the
 * whole session tree. Unknown types intentionally default to "global" so a
 * new OpenCode error type keeps the previous, wider recovery behaviour.
 */
const LOCAL_FAILURE_TYPES = new Set([
  "provider.rate-limit",
  "provider.content-filter",
  "provider.invalid-request",
  "provider.invalid-output",
  "provider.timeout",
])

/**
 * Classify why the current model cannot continue.
 *
 * `local` covers rate limits, content-policy blocks, invalid requests (for
 * example context overflow), invalid or truncated model output, and request
 * timeouts. `global` covers failures that make the provider/model unusable
 * for every agent: no route/transport errors, authentication, quota/spend
 * limits, provider-internal errors, unsupported operations and unknown
 * provider errors.
 */
export function failureScope(error: unknown): FailureScope {
  if (!isRecord(error)) return "global"
  const type = typeof error.type === "string" ? error.type.trim().toLowerCase() : ""
  return LOCAL_FAILURE_TYPES.has(type) ? "local" : "global"
}

const USER_ABORT_PHRASES = [
  "aborted by user",
  "user aborted",
  "cancelled by user",
  "canceled by user",
  "interrupted by user",
]

/**
 * User-requested cancellations must never trigger a model switch.
 * Covers both structured error types and message-only provider errors.
 */
export function isUserAbort(error: unknown): boolean {
  if (!isRecord(error)) return false
  const type = String(error.type ?? "").toLowerCase()
  const name = String(error.name ?? "").toLowerCase()
  const message = String(error.message ?? "").toLowerCase()

  if (type.includes("abort") || name.includes("abort")) return true
  return USER_ABORT_PHRASES.some((phrase) => message.includes(phrase))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
