/**
 * Pure fallback engine helpers: model matching, availability, pick selection,
 * cooldowns and abort detection. No OpenCode runtime APIs are imported here so
 * the logic can be unit tested in plain Node.
 */

import type { ChainEntry, ModelRef } from "./config.ts"

export function matches(ref: ModelRef, model: ModelRef): boolean {
  return (
    ref.providerID === model.providerID &&
    ref.id === model.id &&
    (!ref.variant || ref.variant === model.variant)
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
  if (!ref.variant) return true

  const variants = Array.isArray(model.variants) ? model.variants : []
  return variants.some((variant) => {
    if (typeof variant === "string") return variant === ref.variant
    return isRecord(variant) && variant.id === ref.variant
  })
}

/**
 * Find the first entry strictly after the failed model's position that is not
 * cooling down and is currently available.
 */
export function pickNextEntry(
  chain: readonly ChainEntry[],
  failed: ModelRef,
  available: readonly unknown[],
  cooldowns: Cooldowns,
  now: number,
): ChainEntry | undefined {
  const index = chain.findIndex((entry) => matches(entry.ref, failed))
  if (index === -1) return undefined

  return chain.slice(index + 1).find((entry) => {
    if (matches(entry.ref, failed)) return false
    if (cooldowns.isCooling(entry.ref, now)) return false
    return isAvailable(entry.ref, available)
  })
}

export function firstAvailableEntry(
  chain: readonly ChainEntry[],
  available: readonly unknown[],
): ChainEntry | undefined {
  return chain.find((entry) => isAvailable(entry.ref, available))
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
