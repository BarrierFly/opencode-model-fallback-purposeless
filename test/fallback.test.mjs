import test from "node:test"
import assert from "node:assert/strict"

import plugin, { normalizeDirectory } from "../src/index.ts"
import { resolveConfig, isInvalidModelMarker } from "../src/config.ts"
import { failureScope, resolveFallback, sameRef } from "../src/fallback.ts"

const DEFAULT_AVAILABLE = [
  "opencode/deepseek-v4.1-flash-free",
  "opencode/muse-ember-1.1-free",
  "opencode/iceman-free",
  "opencode/big-pickle",
  "a/one",
  "a/two",
  "a/three",
  "b/one",
  "b/two",
  "b/three",
  "b/other",
  "c/one",
  "c/two",
  "w/one",
  "w/two",
  "f/one",
  "f/two",
  "d/one",
  "d/two",
  "x/one",
  "x/two",
]

const LOCAL_ERROR = { type: "provider.rate-limit", message: "429" }
const GLOBAL_ERROR = { type: "provider.no-route", message: "no route to provider" }

function ref(value) {
  const slash = value.indexOf("/")
  const providerID = value.slice(0, slash)
  const rest = value.slice(slash + 1)
  const hash = rest.indexOf("#")
  if (hash === -1) return { providerID, id: rest }
  return { providerID, id: rest.slice(0, hash), variant: rest.slice(hash + 1) }
}

// ---------------------------------------------------------------------------
// Fake event bus: AsyncIterable backed by a push queue, with an idle helper.
// ---------------------------------------------------------------------------

function createEventBus() {
  const subscriptions = []
  const idleWaiters = []
  let lastOptions

  function isIdle() {
    return subscriptions.length === 0 || subscriptions.every((sub) => sub.waiting || sub.done)
  }

  function checkIdle() {
    if (!isIdle()) return
    idleWaiters.splice(0).forEach((resolve) => resolve())
  }

  function subscribe(options = {}) {
    lastOptions = options
    const buffer = []
    let pendingResolve = null

    const sub = {
      waiting: false,
      done: false,
      push(event) {
        if (sub.done) return
        const types = options.types
        if (types && !types.includes(event.type)) return
        if (pendingResolve) {
          const resolve = pendingResolve
          pendingResolve = null
          sub.waiting = false
          resolve({ done: false, value: event })
        } else {
          buffer.push(event)
        }
      },
    }

    const onAbort = () => {
      if (sub.done) return
      sub.done = true
      sub.waiting = false
      if (pendingResolve) {
        const resolve = pendingResolve
        pendingResolve = null
        resolve({ done: true, value: undefined })
      }
      checkIdle()
    }

    const signal = options.signal
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }

    sub.iterator = {
      next() {
        if (buffer.length > 0) {
          return Promise.resolve({ done: false, value: buffer.shift() })
        }
        if (sub.done) return Promise.resolve({ done: true, value: undefined })
        sub.waiting = true
        checkIdle()
        return new Promise((resolve) => {
          pendingResolve = resolve
        })
      },
      return() {
        onAbort()
        return Promise.resolve({ done: true, value: undefined })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }

    subscriptions.push(sub)
    checkIdle()
    return sub.iterator
  }

  return {
    subscribe,
    emit(event) {
      for (const sub of subscriptions) sub.push(event)
    },
    idle() {
      return new Promise((resolve) => {
        if (isIdle()) resolve()
        else idleWaiters.push(resolve)
      })
    },
    get signal() {
      return lastOptions?.signal
    },
    get types() {
      return lastOptions?.types
    },
  }
}

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

async function createHarness(options = {}, testOptions = {}) {
  const availableModels = testOptions.models ?? DEFAULT_AVAILABLE
  const disabled = new Set(testOptions.disabled ?? [])
  const variantMap = testOptions.variants ?? {}
  const sessions = new Map(
    (testOptions.sessions ?? [{ id: "s1" }]).map((session) => [session.id, { ...session }]),
  )
  const hooks = new Map()
  const switched = []
  const synthetic = []
  const metadataUpdates = []
  const listCalls = []
  const disposed = []
  const bus = testOptions.bus ?? createEventBus()
  const setupErrors = []

  const agents = testOptions.agents ?? []

  const ctx = {
    options,
    location: testOptions.noLocation ? undefined : { directory: testOptions.directory ?? "C:/work" },
    session: {
      hook: async (name, fn) => {
        hooks.set(name, fn)
        return {
          dispose: () => {
            disposed.push(name)
            if (hooks.get(name) === fn) hooks.delete(name)
          },
        }
      },
      switchModel: async (input) => {
        if (testOptions.switchError) throw new Error(testOptions.switchError)
        switched.push(input)
        // Like the host, a switch changes the session's explicit model.
        const session = sessions.get(input.sessionID)
        if (session) session.model = { ...input.model }
      },
      synthetic: testOptions.noSynthetic
        ? undefined
        : testOptions.synthetic
          ? testOptions.synthetic
          : async (input) => {
              if (testOptions.syntheticError) throw new Error(testOptions.syntheticError)
              synthetic.push(input)
            },
      update: async (input) => {
        if (testOptions.updateError) throw new Error(testOptions.updateError)
        metadataUpdates.push(input)
        const session = sessions.get(input.sessionID)
        if (session && input.metadata) session.metadata = { ...input.metadata }
      },
      list: async (input = {}) => {
        listCalls.push(input)
        const { limit = 100, cursor } = input
        if (testOptions.sessionListError) throw new Error(testOptions.sessionListError)
        const all = [...sessions.values()]
        const start = cursor ? Number(cursor) : 0
        const size = testOptions.pageSize ?? limit
        const page = all.slice(start, start + size)
        const nextIndex = start + page.length
        return {
          data: page,
          cursor: nextIndex < all.length ? { next: String(nextIndex) } : {},
        }
      },
      get: async ({ sessionID }) => {
        if (testOptions.getError) throw new Error(testOptions.getError)
        const session = sessions.get(sessionID)
        if (!session) throw new Error(`session not found: ${sessionID}`)
        return session
      },
    },
    agent: {
      list: async () => {
        if (testOptions.agentError) throw new Error(testOptions.agentError)
        return { data: agents }
      },
    },
    model: {
      list: async () => {
        if (testOptions.modelListError) throw new Error(testOptions.modelListError)
        return {
          data: availableModels.map((full) => {
            const slash = full.indexOf("/")
            const providerID = full.slice(0, slash)
            const id = full.slice(slash + 1)
            const variants = variantMap[full] ?? ["default"]
            return {
              providerID,
              id,
              enabled: !disabled.has(full),
              variants: variants.map((variant) => ({ id: variant })),
            }
          }),
        }
      },
    },
  }

  if (!testOptions.noEventApi) ctx.event = bus

  const originalError = console.error
  console.error = (...args) => {
    setupErrors.push(args.map(String).join(" "))
  }
  let cleanup
  try {
    cleanup = await plugin.setup(ctx)
  } finally {
    console.error = originalError
  }
  assert.equal(typeof cleanup, "function", "setup should return a cleanup function")

  async function emit(event) {
    bus.emit(event)
    await bus.idle()
  }

  async function step(sessionID, model) {
    await emit({
      type: "session.step.started",
      data: { sessionID, agent: "build", model, assistantMessageID: "m1" },
    })
  }

  async function executionFailed(sessionID, error, extra = {}) {
    await emit({
      type: "session.execution.failed",
      ...extra,
      data: { sessionID, error },
    })
  }

  /**
   * Invoke the registered retry hook the way OpenCode would and return the
   * (possibly modified) event. After cleanup the hook is gone, so the event
   * passes through untouched.
   */
  async function retry(overrides = {}) {
    const event = {
      sessionID: "s1",
      agent: "build",
      model: ref("a/one"),
      error: LOCAL_ERROR,
      attempt: 2,
      decision: { retry: true, delay: 250 },
      ...overrides,
    }
    const fn = hooks.get("retry")
    if (fn) await fn(event)
    return event
  }

  return {
    ctx,
    bus,
    hooks,
    sessions,
    switched,
    synthetic,
    metadataUpdates,
    listCalls,
    disposed,
    setupErrors,
    cleanup,
    emit,
    step,
    executionFailed,
    retry,
  }
}

async function captureErrors(fn) {
  const original = console.error
  const messages = []
  console.error = (...args) => {
    messages.push(args.map(String).join(" "))
  }
  try {
    await fn()
  } finally {
    console.error = original
  }
  return messages
}

function withNow(now, fn) {
  return async () => {
    const original = Date.now
    Date.now = () => now.value
    try {
      await fn()
    } finally {
      Date.now = original
    }
  }
}

function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function assertResumeTrigger(input, sessionID) {
  assert.deepEqual(input, {
    sessionID,
    text: "[model-fallback] resume",
    description: "model-fallback: resuming after model switch",
    metadata: { "model-fallback": { trigger: true } },
  })
}

function assertNotice(input, sessionID) {
  assert.equal(input.sessionID, sessionID)
  assert.equal(typeof input.text, "string")
  assert.equal(input.description, "model-fallback")
  assert.deepEqual(input.metadata, { "model-fallback": { notice: true } })
  assert.equal(input.resume, false)
}

function syntheticNotices(h) {
  return h.synthetic.filter((item) => item.metadata?.["model-fallback"]?.notice === true)
}

function syntheticTriggers(h) {
  return h.synthetic.filter((item) => item.metadata?.["model-fallback"]?.trigger === true)
}

// ---------------------------------------------------------------------------
// Configuration parsing
// ---------------------------------------------------------------------------

test("resolveConfig parses multiple fallback chains", () => {
  const result = resolveConfig({
    fallbacks: [
      ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "opencode/deepseek-v4.1-flash-free"],
      ["opencode/iceman-free#high", "opencode/big-pickle"],
    ],
  })

  assert.equal(result.warnings.length, 0)
  assert.equal(result.config.fallbacks.length, 2)
  assert.deepEqual(
    result.config.fallbacks[0].map((entry) => (entry.kind === "model" ? `${entry.ref.providerID}/${entry.ref.id}` : entry.raw)),
    ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "opencode/deepseek-v4.1-flash-free"],
  )
  assert.deepEqual(result.config.fallbacks[1][0], {
    kind: "model",
    ref: { providerID: "opencode", id: "iceman-free", variant: "high" },
  })
})

test("resolveConfig treats invalid markers as invalid entries without warnings", () => {
  const result = resolveConfig({ fallbacks: [["a/one", "null", "FAIL", "", "  break  "]] })

  assert.equal(result.warnings.length, 0)
  const chain = result.config.fallbacks[0]
  assert.equal(chain.length, 5)
  assert.deepEqual(chain[0], { kind: "model", ref: { providerID: "a", id: "one" } })
  assert.deepEqual(chain[1], { kind: "invalid", raw: "null" })
  assert.deepEqual(chain[2], { kind: "invalid", raw: "FAIL" })
  assert.deepEqual(chain[3], { kind: "invalid", raw: "" })
  assert.deepEqual(chain[4], { kind: "invalid", raw: "break" })
})

test("resolveConfig warns about invalid model references and keeps them as invalid entries", () => {
  const result = resolveConfig({ fallbacks: [["a/one", "not-a-ref", "a/two"]] })

  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /invalid model reference "not-a-ref"/)
  assert.deepEqual(result.config.fallbacks[0][1], { kind: "invalid", raw: "not-a-ref" })
  assert.deepEqual(result.config.fallbacks[0][2], { kind: "model", ref: { providerID: "a", id: "two" } })
})

test("resolveConfig warns about non-string chain entries and keeps them as invalid", () => {
  const result = resolveConfig({ fallbacks: [["a/one", 42]] })

  assert.ok(result.warnings.some((warning) => /non-string entry 42/.test(warning)))
  assert.deepEqual(result.config.fallbacks[0][1], { kind: "invalid", raw: "42" })
})

test("resolveConfig accepts a flat string array as a single chain", () => {
  const result = resolveConfig({ fallbacks: ["a/one", "a/two"] })

  assert.equal(result.warnings.length, 0)
  assert.equal(result.config.fallbacks.length, 1)
  assert.equal(result.config.fallbacks[0].length, 2)
})

test("resolveConfig warns and skips empty chains and non-array elements", () => {
  const result = resolveConfig({ fallbacks: [["a/one", "a/two"], [], "a/three", 42] })

  assert.ok(result.warnings.some((warning) => /fallbacks\[1\] is empty/.test(warning)))
  assert.ok(result.warnings.some((warning) => /fallbacks\[2\] must be an array/.test(warning)))
  assert.ok(result.warnings.some((warning) => /fallbacks\[3\] must be an array/.test(warning)))
  assert.equal(result.config.fallbacks.length, 1)
})

test("resolveConfig warns when fallbacks is missing", () => {
  const result = resolveConfig({})

  assert.equal(result.config.fallbacks.length, 0)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /no fallbacks configured; fallback disabled/i)
})

test("resolveConfig validates cooldownMs", () => {
  assert.equal(resolveConfig({ fallbacks: [["a/one"]], cooldownMs: 1000 }).config.cooldownMs, 1000)
  assert.equal(resolveConfig({ fallbacks: [["a/one"]], cooldownMs: 0 }).config.cooldownMs, 0)

  const invalid = resolveConfig({ fallbacks: [["a/one"]], cooldownMs: -5 })
  assert.equal(invalid.config.cooldownMs, 5 * 60 * 1000)
  assert.ok(invalid.warnings.some((warning) => /cooldownMs must be a non-negative number/.test(warning)))
})

test("resolveConfig validates maxHops", () => {
  assert.equal(resolveConfig({ fallbacks: [["a/one"]] }).config.maxHops, 20)
  assert.equal(resolveConfig({ fallbacks: [["a/one"]], maxHops: 1 }).config.maxHops, 1)

  for (const maxHops of [0, -1, 1.5, NaN, Infinity, "20"]) {
    const invalid = resolveConfig({ fallbacks: [["a/one"]], maxHops })
    assert.equal(invalid.config.maxHops, 20, String(maxHops))
    assert.ok(
      invalid.warnings.some((warning) => /maxHops must be a positive integer; using 20/.test(warning)),
      String(maxHops),
    )
  }
})

test("isInvalidModelMarker trims and ignores case", () => {
  assert.equal(isInvalidModelMarker(""), true)
  assert.equal(isInvalidModelMarker("   "), true)
  assert.equal(isInvalidModelMarker(" null "), true)
  assert.equal(isInvalidModelMarker("FAIL"), true)
  assert.equal(isInvalidModelMarker("Break"), true)
  assert.equal(isInvalidModelMarker("a/one"), false)
  assert.equal(isInvalidModelMarker(null), false)
  assert.equal(isInvalidModelMarker(123), false)
})

// ---------------------------------------------------------------------------
// Pure fallback resolution
// ---------------------------------------------------------------------------

test("sameRef treats variants as part of the identity", () => {
  const base = { providerID: "a", id: "one" }
  assert.equal(sameRef(base, { ...base }), true)
  assert.equal(sameRef(base, { ...base, variant: "default" }), true)
  assert.equal(sameRef(base, { ...base, variant: "high" }), false)
  assert.equal(sameRef({ ...base, variant: "high" }, { ...base, variant: "high" }), true)
  assert.equal(sameRef({ ...base, variant: "high" }, { ...base, variant: "low" }), false)
  assert.equal(sameRef(base, { providerID: "b", id: "one" }), false)
})

test("failureScope classifies request/context-local provider failures", () => {
  for (const type of [
    "provider.rate-limit",
    "provider.content-filter",
    "provider.invalid-request",
    "provider.invalid-output",
    "provider.timeout",
  ]) {
    assert.equal(failureScope({ type, message: "local" }), "local", type)
  }
})

test("failureScope classifies provider-wide failures as global", () => {
  for (const type of [
    "provider.no-route",
    "provider.transport",
    "provider.auth",
    "provider.quota",
    "provider.free-limit",
    "provider.chatgpt-limit",
    "provider.go-limit",
    "provider.budget-limit",
    "provider.model-budget-limit",
    "provider.internal",
    "provider.unsupported-operation",
    "provider.unknown",
    "provider.error",
  ]) {
    assert.equal(failureScope({ type, message: "global" }), "global", type)
  }
})

test("failureScope defaults to global for unknown or malformed errors", () => {
  assert.equal(failureScope({ type: "provider.some-future-error", message: "?" }), "global")
  assert.equal(failureScope({ type: "tool.execution", message: "?" }), "global")
  assert.equal(failureScope({}), "global")
  assert.equal(failureScope(null), "global")
  assert.equal(failureScope("provider.rate-limit"), "global")
})

test("resolveFallback returns none when the failed model is last or absent", () => {
  const fallbacks = resolveConfig({ fallbacks: [["a/one", "a/two"]] }).config.fallbacks
  assert.equal(resolveFallback(fallbacks, ref("a/two")).kind, "none")
  assert.equal(resolveFallback(fallbacks, ref("b/one")).kind, "none")
})

test("resolveFallback dedupes identical next entries across chains", () => {
  const fallbacks = resolveConfig({
    fallbacks: [
      ["b/one", "b/two", "c/one"],
      ["b/two", "c/one"],
    ],
  }).config.fallbacks

  const result = resolveFallback(fallbacks, ref("b/two"))
  assert.equal(result.kind, "model")
  assert.deepEqual(result.ref, { providerID: "c", id: "one" })
  assert.equal(result.candidates.length, 2)
})

test("resolveFallback treats an explicit default variant as the same candidate", () => {
  const fallbacks = resolveConfig({
    fallbacks: [
      ["b/one", "c/one"],
      ["b/one", "c/one#default"],
    ],
  }).config.fallbacks

  const result = resolveFallback(fallbacks, ref("b/one"))
  assert.equal(result.kind, "model")
  assert.equal(result.candidates.length, 2)
})

test("resolveFallback counts every non-final occurrence within one chain", () => {
  const fallbacks = resolveConfig({
    fallbacks: [["a/one", "b/one", "a/one", "c/one"]],
  }).config.fallbacks

  const result = resolveFallback(fallbacks, ref("a/one"))
  assert.equal(result.kind, "conflict")
  assert.equal(result.candidates.length, 2)
})

test("resolveFallback reports conflict between a valid model and an invalid marker", () => {
  const fallbacks = resolveConfig({
    fallbacks: [
      ["b/one", "c/one"],
      ["b/one", "null"],
    ],
  }).config.fallbacks

  const result = resolveFallback(fallbacks, ref("b/one"))
  assert.equal(result.kind, "conflict")
  assert.equal(result.candidates.length, 2)
})

test("resolveFallback returns invalid when the only next entry is invalid", () => {
  const fallbacks = resolveConfig({
    fallbacks: [
      ["b/one", "null"],
      ["b/one", "fail"],
    ],
  }).config.fallbacks

  const result = resolveFallback(fallbacks, ref("b/one"))
  assert.equal(result.kind, "invalid")
})

// ---------------------------------------------------------------------------
// Retry hook interception
// ---------------------------------------------------------------------------

test("retry, context and compaction hooks are registered and the event stream is subscribed", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  assert.equal(typeof h.hooks.get("retry"), "function")
  assert.equal(typeof h.hooks.get("context"), "function")
  assert.equal(typeof h.hooks.get("compaction"), "function")
  assert.deepEqual(
    [...h.bus.types].sort(),
    ["session.deleted", "session.execution.failed", "session.execution.started", "session.step.started"],
  )
})

test("retryable failures never switch and keep the decision for every attempt", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))

  const attempts = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 50]
  for (const attempt of attempts) {
    const event = await h.retry({ attempt, decision: { retry: true, delay: 250 } })
    assert.deepEqual(event.decision, { retry: true, delay: 250 }, `attempt ${attempt}`)
    assert.deepEqual(event.model, ref("a/one"), `attempt ${attempt} model unchanged`)
    assert.equal(event.attempt, attempt, `attempt ${attempt} attempt unchanged`)
    assert.equal(h.switched.length, 0, `attempt ${attempt} must not switch`)
  }
  assert.equal(h.synthetic.length, 0)
})

test("non-retryable failure switches immediately and syncs event model, attempt and working model", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two", "a/three"]] })
  await h.step("s1", ref("a/one"))

  const event = await h.retry({ attempt: 7, decision: { retry: false } })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, ref("a/two"))
  assert.equal(event.attempt, 2)
  assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("a/two") }])

  // workingModels now tracks a/two, so a later failure resolves the next entry.
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched.map((item) => item.model), [ref("a/two"), ref("a/three")])
})

test("a missing or malformed decision is treated as non-retryable", async () => {
  for (const decision of [undefined, null, "retry", 1]) {
    const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
    await h.step("s1", ref("a/one"))

    const event = await h.retry({ attempt: 2, decision })
    assert.deepEqual(event.decision, { retry: true, delay: 0 }, `decision ${JSON.stringify(decision)}`)
    assert.deepEqual(event.model, ref("a/two"))
    assert.equal(event.attempt, 2)
    assert.equal(h.switched.length, 1)
  }
})

test("non-finite attempts do not affect retryable failures", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))

  for (const attempt of [undefined, NaN, Infinity, "11"]) {
    const event = await h.retry({ attempt })
    assert.deepEqual(event.decision, { retry: true, delay: 250 }, `attempt ${String(attempt)}`)
    assert.equal(event.attempt, attempt)
    assert.equal(h.switched.length, 0)
  }
})

test("a non-finite attempt on a non-retryable failure is logged as attempt 1", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    const event = await h.retry({ attempt: undefined, decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: true, delay: 0 })
    assert.equal(event.attempt, 2)
  })
  assert.ok(messages.some((message) => /\(attempt 1\)/.test(message)), JSON.stringify(messages))
})

test("execution failure after retry budget exhaustion switches and continues from the new model", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "b/one", "c/one", "d/one"]] })
  await h.step("s1", ref("a/one"))

  for (let attempt = 2; attempt <= 11; attempt += 1) {
    await h.retry({ attempt })
  }
  assert.equal(h.switched.length, 0)

  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("b/one") }])
  assert.equal(h.synthetic.length, 2, JSON.stringify(h.synthetic))
  assertNotice(h.synthetic[0], "s1")
  assert.match(h.synthetic[0].text, /switched from a\/one to b\/one/)
  assert.match(h.synthetic[0].text, /scope local/)
  assert.match(h.synthetic[0].text, /\(via execution\.failed\)$/)
  assert.doesNotMatch(h.synthetic[0].text, /s1/)
  assertResumeTrigger(h.synthetic[1], "s1")
  assert.notEqual(h.synthetic[1].resume, false)

  // The tracked working model is b/one now, so the next failure walks on to c/one.
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched.map((item) => item.model), [ref("b/one"), ref("c/one")])
  assertNotice(h.synthetic[2], "s1")
  assertResumeTrigger(h.synthetic[3], "s1")
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched.map((item) => item.model), [ref("b/one"), ref("c/one"), ref("d/one")])
  assert.equal(h.synthetic.length, 6)
  assertNotice(h.synthetic[4], "s1")
  assertResumeTrigger(h.synthetic[5], "s1")
  assert.equal(syntheticNotices(h).length, 3)
  assert.equal(syntheticTriggers(h).length, 3)
})

test("a chain longer than the former 10-slot limit keeps walking on successive failures", async () => {
  const models = []
  for (let i = 0; i <= 11; i += 1) models.push(`p/m${i}`)
  const h = await createHarness({ fallbacks: [models] }, { models })
  await h.step("s1", ref("p/m0"))

  for (let i = 1; i <= 11; i += 1) {
    await h.executionFailed("s1", LOCAL_ERROR)
  }

  assert.deepEqual(
    h.switched.map((item) => item.model),
    models.slice(1).map((model) => ref(model)),
  )
})

test("the last model in a chain or a model without a chain is left alone", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/two"))

  const lastRetryable = await h.retry({ model: ref("a/two"), attempt: 11 })
  assert.deepEqual(lastRetryable.decision, { retry: true, delay: 250 })
  assert.equal(h.switched.length, 0)

  const lastTerminal = await h.retry({ model: ref("a/two"), attempt: 2, decision: { retry: false } })
  assert.deepEqual(lastTerminal.decision, { retry: false })
  assert.equal(h.switched.length, 0)

  const unconfigured = await h.retry({ model: ref("b/one"), attempt: 2, decision: { retry: false } })
  assert.deepEqual(unconfigured.decision, { retry: false })
  assert.equal(h.switched.length, 0)
})

test("a fallback may change only the variant of the same model", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one#high", "a/one"]], cooldownMs: 0 },
    { variants: { "a/one": ["default", "high"] } },
  )

  const event = await h.retry({ model: ref("a/one#high"), decision: { retry: false } })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(h.switched, [
    { sessionID: "s1", model: { providerID: "a", id: "one" } },
  ])
})

test("a fallback to the exact same reference does not switch", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/one"]], cooldownMs: 0 })

  const event = await h.retry({ decision: { retry: false } })

  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.switched.length, 0)
})

test("consistent next entries across chains resolve to that model", async () => {
  const h = await createHarness({
    fallbacks: [
      ["b/one", "b/two", "c/one"],
      ["b/two", "c/one"],
    ],
  })

  const event = await h.retry({ model: ref("b/two"), decision: { retry: false } })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.equal(h.switched.length, 1)
  assert.deepEqual(h.switched[0].model, { providerID: "c", id: "one" })
})

test("conflicting next entries do not switch, keep the decision and warn only once", async () => {
  const h = await createHarness(
    {
      fallbacks: [
        ["b/one", "c/one"],
        ["b/one", "null"],
      ],
    },
    { noSynthetic: true },
  )
  await h.step("s1", ref("b/one"))

  const messages = await captureErrors(async () => {
    const first = await h.retry({ model: ref("b/one"), decision: { retry: false } })
    assert.deepEqual(first.decision, { retry: false })
    const second = await h.retry({ model: ref("b/one"), decision: { retry: false } })
    assert.deepEqual(second.decision, { retry: false })
    const third = await h.retry({ model: ref("b/one"), decision: { retry: false } })
    assert.deepEqual(third.decision, { retry: false })
  })

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
  const conflicts = messages.filter((message) => /conflicting fallbacks/.test(message))
  assert.equal(conflicts.length, 1, `expected exactly one conflict warning, got: ${JSON.stringify(messages)}`)
  assert.ok(
    /b\/one/.test(conflicts[0]) &&
      /c\/one/.test(conflicts[0]) &&
      /null/.test(conflicts[0]) &&
      /chain 1/.test(conflicts[0]) &&
      /chain 2/.test(conflicts[0]),
    `expected conflict warning details, got: ${conflicts[0]}`,
  )
})

test("invalid next entries (null / fail / break / empty) never switch", async () => {
  for (const marker of ["null", "fail", "break", "", "  "]) {
    const h = await createHarness({ fallbacks: [["b/one", marker]] }, { noSynthetic: true })
    await h.step("s1", ref("b/one"))

    const event = await h.retry({ model: ref("b/one"), decision: { retry: false } })

    assert.deepEqual(event.decision, { retry: false }, `marker ${JSON.stringify(marker)}`)
    assert.equal(h.switched.length, 0, `marker ${JSON.stringify(marker)} must not switch`)
    assert.equal(h.synthetic.length, 0)
  }
})

test("an unavailable next entry blocks fallback instead of being skipped", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/missing", "a/two"]] },
    { models: ["a/one", "a/two"] },
  )
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    const event = await h.retry({ decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: false })
    await h.retry({ decision: { retry: false } })
  })

  assert.equal(h.switched.length, 0)
  const warnings = messages.filter((message) => /no available fallback model/.test(message))
  assert.equal(warnings.length, 1, `expected a single warning, got: ${JSON.stringify(messages)}`)
})

test("a model.list failure results in no switch instead of throwing", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { modelListError: "registry unavailable" },
  )
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    const event = await h.retry({ decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: false })
  })

  assert.equal(h.switched.length, 0)
  assert.ok(messages.some((message) => /could not list models/.test(message)))
  assert.ok(messages.some((message) => /no available fallback model/.test(message)))
})

test("a disabled next entry blocks fallback", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { disabled: ["a/two"] },
  )
  await h.step("s1", ref("a/one"))

  const event = await h.retry({ decision: { retry: false } })
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.switched.length, 0)
})

test("a cooling next entry blocks fallback", async () => {
  await withNow({ value: 1_000_000 }, async () => {
    const h = await createHarness({
      fallbacks: [
        ["b/two", "c/one"],
        ["a/one", "b/two"],
      ],
      cooldownMs: 60_000,
    })

    // First failure cools b/two down while switching to c/one.
    await h.step("s1", ref("b/two"))
    const first = await h.retry({ model: ref("b/two"), decision: { retry: false } })
    assert.deepEqual(first.decision, { retry: true, delay: 0 })
    assert.equal(h.switched.length, 1)
    assert.equal(h.switched[0].model.id, "one")

    // a/one's next entry is b/two, which is now cooling.
    await h.step("s1", ref("a/one"))
    const second = await h.retry({ model: ref("a/one"), decision: { retry: false } })
    assert.deepEqual(second.decision, { retry: false })
    assert.equal(h.switched.length, 1, "b/two is cooling and must not be selected")
  })
})

test("native retries before a switch do not cool the failed model down", async () => {
  await withNow({ value: 1_000_000 }, async () => {
    const h = await createHarness({
      fallbacks: [
        ["b/two", "c/one"],
        ["a/one", "b/two"],
      ],
      cooldownMs: 60_000,
    })

    // b/two fails repeatedly but only native retries happen: it must stay usable.
    await h.step("s1", ref("b/two"))
    for (let attempt = 2; attempt <= 11; attempt += 1) {
      await h.retry({ model: ref("b/two"), attempt })
    }
    assert.equal(h.switched.length, 0)

    // a/one can still fall back to b/two.
    await h.step("s1", ref("a/one"))
    const event = await h.retry({ model: ref("a/one"), decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: true, delay: 0 })
    assert.deepEqual(h.switched.map((item) => item.model), [ref("b/two")])
  })
})

// ---------------------------------------------------------------------------
// Session tree switching
// ---------------------------------------------------------------------------

test("root and child sessions whose working and designated models both match are switched", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "c1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, ref("a/two"))
  assert.equal(event.attempt, 2)
  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
})

test("a global non-retryable failure switches the whole session tree immediately", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({
    sessionID: "c1",
    attempt: 2,
    decision: { retry: false },
    error: { type: "provider.internal", message: "500" },
  })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
})

test("a local failure on the root agent leaves subagents alone", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "r1", decision: { retry: false }, error: LOCAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(h.switched, [{ sessionID: "r1", model: ref("a/two") }])
})

test("a rate-limited failed session switches only itself, not the rest of the session tree", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  // Reactive path: the execution already failed, so no retry decision exists.
  await h.executionFailed("c1", LOCAL_ERROR)

  assert.deepEqual(h.switched, [{ sessionID: "c1", model: ref("a/two") }])
  assert.equal(h.synthetic.length, 2)
  assertNotice(h.synthetic[0], "c1")
  assertResumeTrigger(h.synthetic[1], "c1")
})

test("a global failure in session.execution.failed switches the whole session tree reactively", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  await h.executionFailed("c1", GLOBAL_ERROR)

  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
  // Only the failed session c1 gets a transcript notice and a resume trigger;
  // sibling r1 is switched and logged to stderr but not notified or woken.
  assert.equal(h.synthetic.length, 2, JSON.stringify(h.synthetic))
  assert.deepEqual(
    syntheticNotices(h).map((item) => item.sessionID),
    ["c1"],
  )
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID),
    ["c1"],
  )
  for (const notice of syntheticNotices(h)) assertNotice(notice, notice.sessionID)

  // Only the failed session is immediately tracked as working on a/two; the
  // sibling r1 is switched too but has not executed on a/two yet, so a later
  // failure of c1 only advances c1 until r1 actually runs on the new model.
  const next = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await next.step("r1", ref("a/one"))
  await next.step("c1", ref("a/one"))
  await next.executionFailed("c1", GLOBAL_ERROR)
  assert.deepEqual(
    next.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:two"],
  )
  await next.executionFailed("c1", GLOBAL_ERROR)
  assert.deepEqual(
    next.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:three", "c1:two", "r1:two"],
  )
})

test("reactive fallback ignores non-provider errors, user aborts and foreign locations", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1" }] },
  )
  await h.step("s1", ref("a/one"))

  for (const error of [
    { type: "tool.execution", message: "tool failed" },
    { type: "output-limit", message: "truncated" },
    { type: "provider.aborted", message: "aborted by user" },
    { type: "provider.rate-limit", message: "Aborted by user" },
  ]) {
    await h.executionFailed("s1", error)
  }
  await h.executionFailed("s1", LOCAL_ERROR, { location: { directory: "D:/other" } })

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})

test("reactive fallback marks cooldowns like the retry hook", async () => {
  await withNow({ value: 1_000_000 }, async () => {
    const h = await createHarness({
      fallbacks: [
        ["b/two", "c/one"],
        ["a/one", "b/two"],
      ],
      cooldownMs: 60_000,
    })

    await h.step("s1", ref("b/two"))
    await h.executionFailed("s1", LOCAL_ERROR)
    assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("c/one") }])
    assert.equal(h.synthetic.length, 2)
    assertNotice(h.synthetic[0], "s1")
    assertResumeTrigger(h.synthetic[1], "s1")

    await h.step("s1", ref("a/one"))
    const event = await h.retry({ model: ref("a/one"), decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: false })
    assert.equal(h.switched.length, 1, "b/two is cooling and must not be selected")
    assert.equal(h.synthetic.length, 3, "blocked retry shows a notice but no resume trigger")
    assertNotice(h.synthetic[2], "s1")
    assert.match(h.synthetic[2].text, /cooling down/)
    assert.equal(syntheticTriggers(h).length, 1, "blocked retry must not trigger a resume")

    // Reactive path is blocked by the cooling target too: notice, no switch, no resume.
    const reactive = await createHarness({
      fallbacks: [
        ["b/two", "c/one"],
        ["a/one", "b/two"],
      ],
      cooldownMs: 60_000,
    })
    await reactive.step("s1", ref("b/two"))
    await reactive.executionFailed("s1", LOCAL_ERROR)
    assert.deepEqual(reactive.switched, [{ sessionID: "s1", model: ref("c/one") }])
    assert.equal(reactive.synthetic.length, 2)
    assertNotice(reactive.synthetic[0], "s1")
    assertResumeTrigger(reactive.synthetic[1], "s1")
    await reactive.step("s1", ref("a/one"))
    await reactive.executionFailed("s1", LOCAL_ERROR)
    assert.equal(reactive.switched.length, 1, "b/two is cooling and must not be selected")
    assert.equal(reactive.synthetic.length, 3, "blocked reactive fallback shows a notice but no resume")
    assertNotice(reactive.synthetic[2], "s1")
    assert.match(reactive.synthetic[2].text, /cooling down/)
    assert.equal(syntheticTriggers(reactive).length, 1, "blocked reactive fallback must not resume")
  })
})

test("every local failure type switches only the failed session", async () => {
  const localErrors = [
    { type: "provider.rate-limit", message: "429" },
    { type: "provider.content-filter", message: "blocked by policy" },
    { type: "provider.invalid-request", message: "context overflow" },
    { type: "provider.invalid-output", message: "invalid output" },
    { type: "provider.timeout", message: "request timed out" },
  ]

  for (const error of localErrors) {
    const h = await createHarness(
      { fallbacks: [["a/one", "a/two"]] },
      { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
    )

    await h.step("r1", ref("a/one"))
    await h.step("c1", ref("a/one"))

    const event = await h.retry({ sessionID: "c1", decision: { retry: false }, error })

    assert.deepEqual(event.decision, { retry: true, delay: 0 }, error.type)
    assert.deepEqual(
      h.switched,
      [{ sessionID: "c1", model: ref("a/two") }],
      `${error.type} must only switch the failed session`,
    )
  }
})

test("a local failure with a session.get failure is caught and does not switch", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { getError: "session get failed", sessions: [{ id: "s1" }] },
  )

  await h.step("s1", ref("a/one"))

  let event
  const messages = await captureErrors(async () => {
    event = await h.retry({ decision: { retry: false }, error: LOCAL_ERROR })
  })

  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.switched.length, 0)
  assert.ok(messages.some((message) => /could not get session s1/.test(message)))
})

test("a local failure does not list the session tree", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessionListError: "session registry unavailable",
      sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  let event
  const messages = await captureErrors(async () => {
    event = await h.retry({ sessionID: "c1", decision: { retry: false }, error: LOCAL_ERROR })
  })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(h.switched, [{ sessionID: "c1", model: ref("a/two") }])
  assert.ok(
    !messages.some((message) => /could not list sessions/.test(message)),
    `local fallback must not list sessions, got: ${JSON.stringify(messages)}`,
  )
})

test("a local failure on a session whose designated model differs is not switched", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        { id: "r1" },
        { id: "c1", parentID: "r1", model: ref("b/one") },
      ],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({
    sessionID: "c1",
    attempt: 5,
    decision: { retry: false },
    error: LOCAL_ERROR,
  })

  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(event.model, ref("a/one"))
  assert.equal(event.attempt, 5)
  assert.equal(h.switched.length, 0)
})

test("a local failure on an archived failed session does not switch or force a retry", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        { id: "r1", time: { archived: 123 } },
        { id: "c1", parentID: "r1" },
      ],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({
    sessionID: "r1",
    attempt: 5,
    decision: { retry: false },
    error: LOCAL_ERROR,
  })

  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(event.model, ref("a/one"))
  assert.equal(event.attempt, 5)
  assert.equal(h.switched.length, 0)
})

test("sessions with a different working or designated model are left alone", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        { id: "r1" },
        { id: "c1", parentID: "r1", model: ref("b/one") },
      ],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "r1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  // c1's designated model is b/one, so it is not switched; r1 still is.
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, ref("a/two"))
  assert.equal(event.attempt, 2)
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["r1"],
  )
})

test("a failed session whose designated model differs is not switched and keeps the decision", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        { id: "r1" },
        { id: "c1", parentID: "r1", model: ref("b/one") },
      ],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "c1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  // c1 is not switched (designated b/one) and its designated model is not the
  // target (a/two), so OpenCode's decision stays untouched. r1 is still moved.
  assert.deepEqual(event.decision, { retry: false })
  // The failed session itself did not switch, so its event model/attempt stay.
  assert.deepEqual(event.model, ref("a/one"))
  assert.equal(event.attempt, 11)
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["r1"],
  )
})

test("a failed session already designated to the target is not switched but retries immediately", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three"]] },
    { sessions: [{ id: "s1", model: ref("a/two") }] },
  )

  await h.step("s1", ref("a/one"))

  const event = await h.retry({ attempt: 5, decision: { retry: false } })

  assert.equal(h.switched.length, 0)
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  // The failed session was not switched, so the event fields stay unchanged.
  assert.deepEqual(event.model, ref("a/one"))
  assert.equal(event.attempt, 5)

  // The forced retry runs on the designated target a/two; working-model
  // tracking follows it, so a later failure walks on to a/three.
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("a/three") }])
})

test("a variant mismatch between working and designated models is left alone", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one#high", "a/two"]], cooldownMs: 0 },
    { sessions: [{ id: "s1", model: ref("a/one") }] },
  )

  await h.step("s1", ref("a/one#high"))

  const event = await h.retry({
    model: ref("a/one#high"),
    attempt: 5,
    decision: { retry: false },
  })

  assert.equal(h.switched.length, 0)
  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(event.model, ref("a/one#high"))
  assert.equal(event.attempt, 5)
})

test("an unset variant and the explicit default variant are the same selection", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1", model: ref("a/one") }] },
  )

  await h.step("s1", ref("a/one#default"))

  const event = await h.retry({
    model: ref("a/one#default"),
    attempt: 11,
    decision: { retry: false },
  })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, ref("a/two"))
  assert.equal(event.attempt, 2)
  assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("a/two") }])
})

test("archived sessions are skipped", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        { id: "r1", time: { archived: 123 } },
        { id: "c1", parentID: "r1" },
      ],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "c1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, ref("a/two"))
  assert.equal(event.attempt, 2)
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["c1"],
  )
})

test("an archived failed session does not force a retry", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        { id: "r1", time: { archived: 123 } },
        { id: "c1", parentID: "r1" },
      ],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "r1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(event.model, ref("a/one"))
  assert.equal(event.attempt, 11)
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["c1"],
  )
})

test("session list failure falls back to the failed session and its ancestors", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessionListError: "session registry unavailable",
      sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }],
    },
  )

  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const event = await h.retry({ sessionID: "c1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, ref("a/two"))
  assert.equal(event.attempt, 2)
  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
})

test("pagination collects the entire session tree", async () => {
  const sessions = [{ id: "r1" }]
  for (let i = 1; i <= 4; i += 1) sessions.push({ id: `c${i}`, parentID: "r1" })

  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions, pageSize: 2 },
  )

  await h.step("r1", ref("a/one"))
  for (let i = 1; i <= 4; i += 1) await h.step(`c${i}`, ref("a/one"))

  const event = await h.retry({ sessionID: "c3", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "c2", "c3", "c4", "r1"],
  )
})

test("session tree listing is filtered by the instance location directory", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { directory: "C:\\Work\\Project", sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))
  await h.retry({ sessionID: "c1", decision: { retry: false }, error: GLOBAL_ERROR })

  assert.ok(h.listCalls.length > 0)
  assert.ok(h.listCalls.every((input) => input.directory === "C:\\Work\\Project"))
  assert.equal(h.switched.length, 2)

  const noLocation = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { noLocation: true, sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await noLocation.step("r1", ref("a/one"))
  await noLocation.step("c1", ref("a/one"))
  await noLocation.retry({ sessionID: "c1", decision: { retry: false }, error: GLOBAL_ERROR })

  assert.ok(noLocation.listCalls.length > 0)
  assert.ok(noLocation.listCalls.every((input) => !("directory" in input)))
  assert.equal(noLocation.switched.length, 2)
})

// ---------------------------------------------------------------------------
// Failure classification and robustness
// ---------------------------------------------------------------------------

test("non-provider errors and user aborts are ignored", async () => {
  const errors = [
    { type: "tool.execution", message: "tool failed" },
    { type: "permission.denied", message: "denied" },
    { type: "aborted", message: "aborted" },
    { type: "compaction.failed", message: "compaction failed" },
    { type: "output-limit", message: "output limit" },
    { type: "empty-response", message: "empty response" },
    { type: "provider.aborted", message: "aborted by user" },
    { type: "provider.rate-limit", message: "Aborted by user" },
    { type: "provider.rate-limit", message: "user cancelled by user" },
  ]

  for (const error of errors) {
    const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
    await h.step("s1", ref("a/one"))

    const event = await h.retry({ error, decision: { retry: false } })

    assert.deepEqual(event.decision, { retry: false }, `${error.type} must not change the decision`)
    assert.equal(h.switched.length, 0, `${error.type} must not switch`)
  }

  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))
  const event = await h.retry({ error: { type: "provider.rate-limit", message: "429" }, decision: { retry: false } })
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
})

test("a switch logs the failure cause, scope and attempt", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    await h.retry({ attempt: 11, decision: { retry: false }, error: LOCAL_ERROR })
  })

  const switched = messages.filter((message) => /switched session s1/.test(message))
  assert.equal(switched.length, 1, `expected one switch log, got: ${JSON.stringify(messages)}`)
  assert.ok(/provider\.rate-limit/.test(switched[0]), switched[0])
  assert.ok(/429/.test(switched[0]), switched[0])
  assert.ok(/scope local/.test(switched[0]), switched[0])
  assert.ok(/attempt 11/.test(switched[0]), switched[0])
  assert.ok(/\(via retry hook\)$/.test(switched[0]), switched[0])

  // The decision is also shown as a non-resuming synthetic notice in the
  // failed session; the retry hook path sends no resume trigger. The
  // transcript text omits the session id and carries the same source tag.
  assert.equal(h.synthetic.length, 1, JSON.stringify(h.synthetic))
  assertNotice(h.synthetic[0], "s1")
  assert.match(h.synthetic[0].text, /switched from a\/one to a\/two/)
  assert.doesNotMatch(h.synthetic[0].text, /session s1/)
  assert.ok(/provider\.rate-limit/.test(h.synthetic[0].text), h.synthetic[0].text)
  assert.ok(/scope local/.test(h.synthetic[0].text), h.synthetic[0].text)
  assert.ok(/attempt 11/.test(h.synthetic[0].text), h.synthetic[0].text)
  assert.ok(/\(via retry hook\)$/.test(h.synthetic[0].text), h.synthetic[0].text)
  assert.equal(syntheticTriggers(h).length, 0)
})

test("transcript notices truncate long error messages, omit session ids and tag their source", async () => {
  const longMessage = "x".repeat(300)
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    await h.retry({
      error: { type: "provider.no-route", message: longMessage },
      decision: { retry: false },
    })
  })

  const stderrLine = messages.find((message) => /switched session s1/.test(message))
  assert.ok(stderrLine, JSON.stringify(messages))
  assert.ok(stderrLine.includes(`provider.no-route: ${"x".repeat(197)}...`), stderrLine)
  assert.ok(stderrLine.endsWith("(via retry hook)"), stderrLine)

  assert.equal(h.synthetic.length, 1, JSON.stringify(h.synthetic))
  const notice = h.synthetic[0]
  assertNotice(notice, "s1")
  assert.ok(notice.text.includes(`provider.no-route: ${"x".repeat(77)}...`), notice.text)
  assert.ok(notice.text.includes("[scope global]"), notice.text)
  assert.ok(notice.text.endsWith("(via retry hook)"), notice.text)
  assert.doesNotMatch(notice.text, /session s1/)
})

test("a global switch logs every switched session but only notifies the failed session", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  const messages = await captureErrors(async () => {
    await h.retry({ sessionID: "r1", attempt: 11, decision: { retry: false }, error: GLOBAL_ERROR })
  })

  assert.equal(messages.filter((message) => /switched session (r1|c1)/.test(message)).length, 2, JSON.stringify(messages))
  assert.equal(h.synthetic.length, 1, JSON.stringify(h.synthetic))
  assert.deepEqual(h.synthetic.map((item) => item.sessionID), ["r1"])
  assertNotice(h.synthetic[0], "r1")
  assert.equal(syntheticTriggers(h).length, 0)
  assert.deepEqual(h.switched.map((item) => item.sessionID).sort(), ["c1", "r1"])
})

test("blocked and failed switches are logged and shown as synthetic notices", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("b/one"))
  const blocked = await captureErrors(async () => {
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
  })
  assert.equal(h.synthetic.length, 1, JSON.stringify(h.synthetic))
  assertNotice(h.synthetic[0], "s1")
  assert.match(h.synthetic[0].text, /no fallback model is configured after it/)
  assert.match(h.synthetic[0].text, /provider\.rate-limit/)
  assert.equal(syntheticTriggers(h).length, 0)
  const noneLog = blocked.find((message) => /no fallback model is configured after it/.test(message))
  assert.ok(noneLog, JSON.stringify(blocked))
  assert.ok(/provider\.rate-limit/.test(noneLog), noneLog)

  const failing = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { switchError: "switch rejected" },
  )
  await failing.step("s1", ref("a/one"))
  const failedMessages = await captureErrors(async () => {
    await failing.retry({ decision: { retry: false } })
  })
  assert.equal(failing.synthetic.length, 2, JSON.stringify(failing.synthetic))
  assert.ok(failing.synthetic.every((item) => item.sessionID === "s1"))
  assert.ok(failing.synthetic.every((item) => item.metadata?.["model-fallback"]?.notice === true))
  assert.ok(failing.synthetic.every((item) => item.resume === false))
  for (const notice of failing.synthetic) assertNotice(notice, "s1")
  const failureNotice = failing.synthetic.find((item) => /failed to switch from a\/one to a\/two/.test(item.text))
  assert.ok(failureNotice, JSON.stringify(failing.synthetic))
  assert.ok(/switch rejected/.test(failureNotice.text), failureNotice.text)
  assert.ok(/\(via retry hook\)$/.test(failureNotice.text), failureNotice.text)
  assert.doesNotMatch(failureNotice.text, /session s1/)
  assert.ok(
    failing.synthetic.some((item) => /no eligible session/.test(item.text)),
    JSON.stringify(failing.synthetic),
  )
  assert.equal(syntheticTriggers(failing).length, 0)
  const failureLog = failedMessages.find((message) => /failed to switch session s1/.test(message))
  assert.ok(failureLog, JSON.stringify(failedMessages))
  assert.ok(/switch rejected/.test(failureLog), failureLog)
  assert.ok(
    failedMessages.some((message) => /no eligible session/.test(message)),
    JSON.stringify(failedMessages),
  )

  // Reactive blocked switches (no fallback configured) show a notice but no resume trigger.
  const none = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await none.step("s1", ref("b/one"))
  const noneMessages = await captureErrors(async () => {
    await none.executionFailed("s1", LOCAL_ERROR)
  })
  assert.equal(none.switched.length, 0)
  assert.equal(none.synthetic.length, 1, JSON.stringify(none.synthetic))
  assertNotice(none.synthetic[0], "s1")
  assert.match(none.synthetic[0].text, /no fallback model is configured after it/)
  assert.match(none.synthetic[0].text, /\(via execution\.failed\)$/)
  assert.equal(syntheticTriggers(none).length, 0)
  assert.ok(
    noneMessages.some(
      (message) =>
        /no fallback model is configured after it/.test(message) && /\(via execution\.failed\)$/.test(message),
    ),
    JSON.stringify(noneMessages),
  )
})

test("a failed or missing synthetic notice or resume does not break fallback", async () => {
  const failing = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { syntheticError: "inbox unavailable" },
  )
  await failing.step("s1", ref("a/one"))
  const messages = await captureErrors(async () => {
    const event = await failing.retry({ decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: true, delay: 0 })
  })
  assert.equal(failing.switched.length, 1)
  assert.equal(failing.synthetic.length, 0)
  assert.ok(messages.some((message) => /switched session s1/.test(message)), JSON.stringify(messages))
  assert.ok(
    messages.some((message) => /could not show fallback notice in session s1/.test(message)),
    JSON.stringify(messages),
  )
  assert.ok(
    !messages.some((message) => /could not resume session/.test(message)),
    JSON.stringify(messages),
  )

  // Reactive notice and resume failures are caught and logged; the switch still succeeds.
  const reactive = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { syntheticError: "inbox unavailable" },
  )
  await reactive.step("s1", ref("a/one"))
  const reactiveMessages = await captureErrors(async () => {
    await reactive.executionFailed("s1", LOCAL_ERROR)
  })
  assert.equal(reactive.switched.length, 1)
  assert.ok(
    reactiveMessages.some((message) => /could not show fallback notice in session s1/.test(message)),
    JSON.stringify(reactiveMessages),
  )
  assert.ok(
    reactiveMessages.some((message) => /could not resume session s1 after model switch/.test(message)),
    JSON.stringify(reactiveMessages),
  )
  assert.ok(
    reactiveMessages.some((message) => /inbox unavailable/.test(message)),
    JSON.stringify(reactiveMessages),
  )

  const missing = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { noSynthetic: true },
  )
  await missing.step("s1", ref("a/one"))
  const event = await missing.retry({ decision: { retry: false } })
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.equal(missing.switched.length, 1)

  const missingReactive = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { noSynthetic: true },
  )
  await missingReactive.step("s1", ref("a/one"))
  const missingMessages = await captureErrors(async () => {
    await missingReactive.executionFailed("s1", LOCAL_ERROR)
  })
  assert.equal(missingReactive.switched.length, 1)
  assert.ok(
    missingMessages.some((message) => /could not resume session s1 after model switch/.test(message)),
    JSON.stringify(missingMessages),
  )
  assert.ok(
    !missingMessages.some((message) => /could not show fallback notice/.test(message)),
    "missing session.synthetic should silently skip notices",
  )
})

test("a rejected synthetic promise is caught and logged without breaking fallback", async () => {
  const rejecting = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { synthetic: () => Promise.reject(new Error("inbox rejected")) },
  )
  await rejecting.step("s1", ref("a/one"))
  const messages = await captureErrors(async () => {
    const event = await rejecting.retry({ decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: true, delay: 0 })
    await new Promise((resolve) => setImmediate(resolve))
  })
  assert.equal(rejecting.switched.length, 1)
  assert.ok(
    messages.some((message) => /could not show fallback notice in session s1: inbox rejected/.test(message)),
    JSON.stringify(messages),
  )

  const reactive = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { synthetic: () => Promise.reject(new Error("inbox rejected")) },
  )
  await reactive.step("s1", ref("a/one"))
  const reactiveMessages = await captureErrors(async () => {
    await reactive.executionFailed("s1", LOCAL_ERROR)
    await new Promise((resolve) => setImmediate(resolve))
  })
  assert.equal(reactive.switched.length, 1)
  assert.ok(
    reactiveMessages.some((message) => /could not show fallback notice in session s1: inbox rejected/.test(message)),
    JSON.stringify(reactiveMessages),
  )
  assert.ok(
    reactiveMessages.some((message) => /could not resume session s1 after model switch: inbox rejected/.test(message)),
    JSON.stringify(reactiveMessages),
  )
})

test("a sibling resume that cannot be sent is logged and still publishes its claim", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }], syntheticError: "inbox unavailable" },
  )
  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))
  await captureErrors(async () => {
    await h.executionFailed("c1", GLOBAL_ERROR)
  })

  const messages = await captureErrors(async () => {
    await h.executionFailed("r1", GLOBAL_ERROR)
    await new Promise((resolve) => setImmediate(resolve))
  })
  assert.ok(
    messages.some((message) => /could not resume session r1 after model switch: inbox unavailable/.test(message)),
    JSON.stringify(messages),
  )
  // The claim was published before the send: abort-confirm waits on it and,
  // with no execution arriving, asks once it expires instead of staying silent.
  assert.deepEqual(
    h.metadataUpdates.map((item) => `${item.sessionID}:${item.metadata["model-fallback"].claim.state}`),
    ["c1:switching", "c1:switching", "r1:switching"],
  )
  assert.equal(h.switched.length, 2)
})

test("blocked fallbacks log the failure cause once per session/model/reason", async () => {
  // No fallback configured for the failed model.
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("b/one"))
  const none = await captureErrors(async () => {
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
  })
  const noneLogs = none.filter((message) => /not switching from b\/one/.test(message))
  assert.equal(noneLogs.length, 1, JSON.stringify(none))
  assert.ok(/no fallback model is configured/.test(noneLogs[0]), noneLogs[0])
  assert.ok(/provider\.rate-limit/.test(noneLogs[0]), noneLogs[0])

  // Non-provider errors and user aborts.
  const h2 = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h2.step("s1", ref("a/one"))
  const ignored = await captureErrors(async () => {
    await h2.retry({ error: { type: "tool.execution", message: "tool failed" }, decision: { retry: false } })
    await h2.retry({ error: { type: "tool.execution", message: "tool failed" }, decision: { retry: false } })
  })
  const ignoredLogs = ignored.filter((message) => /not switching from a\/one/.test(message))
  assert.equal(ignoredLogs.length, 1, JSON.stringify(ignored))
  assert.ok(/not a provider failure/.test(ignoredLogs[0]), ignoredLogs[0])
  assert.ok(/tool\.execution/.test(ignoredLogs[0]), ignoredLogs[0])

  const aborted = await captureErrors(async () => {
    await h2.retry({ error: { type: "provider.aborted", message: "aborted by user" }, decision: { retry: false } })
  })
  const abortLogs = aborted.filter((message) => /not switching from a\/one/.test(message))
  assert.equal(abortLogs.length, 1, JSON.stringify(aborted))
  assert.ok(/user abort/.test(abortLogs[0]), abortLogs[0])

  // No eligible session matches the failed model.
  const h3 = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1", model: ref("b/one") }] },
  )
  await h3.step("s1", ref("a/one"))
  const noSession = await captureErrors(async () => {
    await h3.retry({ model: ref("a/one"), error: GLOBAL_ERROR, decision: { retry: false } })
  })
  const noSessionLogs = noSession.filter((message) => /not switching from a\/one to a\/two/.test(message))
  assert.equal(noSessionLogs.length, 1, JSON.stringify(noSession))
  assert.ok(/no eligible session/.test(noSessionLogs[0]), noSessionLogs[0])
  assert.ok(/provider\.no-route/.test(noSessionLogs[0]), noSessionLogs[0])
})

test("native retries before a switch log nothing", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    for (let attempt = 2; attempt <= 11; attempt += 1) {
      await h.retry({ attempt })
    }
  })

  assert.deepEqual(messages, [])
})

test("normalizeDirectory folds Windows path boundary cases consistently", () => {
  const cases = [
    ["drive case and mixed separators", "C:\\Work/Sub\\Dir", "c:/work/sub/dir"],
    ["drive case lowercase", "c:\\work\\sub\\dir", "c:/work/sub/dir"],
    ["trailing slash", "C:\\Work\\Project\\", "c:/work/project"],
    ["trailing forward slashes", "C:/Work/Project///", "c:/work/project"],
    ["drive root trailing slash", "C:/", "c:/"],
    ["bare lowercase drive", "c:", "c:/"],
    ["bare uppercase drive", "C:", "c:/"],
    ["drive root backslash", "C:\\", "c:/"],
    ["UNC backslashes with trailing slash", "\\\\server\\share\\", "//server/share"],
    ["UNC forward slashes", "//server/share", "//server/share"],
    ["extended-length prefix forward slash", "//?/C:\\x", "//?/c:/x"],
    ["extended-length prefix backslashes", "\\\\?\\C:\\x\\", "//?/c:/x"],
  ]
  for (const [label, input, expected] of cases) {
    assert.equal(normalizeDirectory(input), expected, `${label}: ${JSON.stringify(input)}`)
  }

  // Equivalent spellings normalize to the same value.
  assert.equal(normalizeDirectory("C:\\"), normalizeDirectory("c:"))
  assert.equal(normalizeDirectory("c:"), normalizeDirectory("C:/"))
  assert.equal(normalizeDirectory("C:\\Work\\Project\\"), normalizeDirectory("c:/work/project"))
  assert.equal(normalizeDirectory("\\\\server\\share\\"), normalizeDirectory("//server/share"))
  assert.equal(normalizeDirectory("//?/C:\\x"), normalizeDirectory("\\\\?\\C:\\x\\"))
})

test("events from a different location are ignored", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1", model: ref("a/one") }] },
  )

  await h.emit({
    type: "session.step.started",
    location: { directory: "D:/other" },
    data: { sessionID: "c1", model: ref("b/one") },
  })

  const event = await h.retry({ sessionID: "r1", decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  // The foreign step event was ignored, so c1 still uses its designated a/one.
  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
})

test("location-less reactive failures use session.location.directory with normalized comparison", async () => {
  const foreignMessages = []
  const foreign = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      directory: "C:\\Work\\",
      sessions: [{ id: "s1", model: ref("a/one"), location: { directory: "D:\\Other\\" } }],
    },
  )
  const messages = await captureErrors(async () => {
    await foreign.executionFailed("s1", LOCAL_ERROR)
  })
  foreignMessages.push(...messages)
  assert.deepEqual(foreignMessages, [])
  assert.equal(foreign.switched.length, 0)
  assert.equal(foreign.synthetic.length, 0)

  const matching = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      directory: "c:/work",
      sessions: [{ id: "s1", model: ref("a/one"), location: { directory: "C:\\WORK\\" } }],
    },
  )
  await matching.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(matching.switched, [{ sessionID: "s1", model: ref("a/two") }])
  assert.equal(matching.synthetic.length, 2)
  assertNotice(matching.synthetic[0], "s1")
  assertResumeTrigger(matching.synthetic[1], "s1")
})

test("multiple plugin instances sharing an event bus handle location-less failures only in the owning directory", async () => {
  const bus = createEventBus()
  const sessions = [
    { id: "sA", model: ref("a/one"), location: { directory: "C:\\Work\\Project\\" } },
    { id: "sB", model: ref("a/one"), location: { directory: "D:/Other/Project" } },
  ]
  const a = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { bus, directory: "c:/work/project", sessions },
  )
  const b = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { bus, directory: "D:\\other\\project\\", sessions },
  )

  const messages = await captureErrors(async () => {
    await a.executionFailed("sA", GLOBAL_ERROR)
    assert.deepEqual(a.switched, [{ sessionID: "sA", model: ref("a/two") }])
    assert.equal(b.switched.length, 0)
    assert.deepEqual(a.synthetic.map((item) => item.sessionID), ["sA", "sA"])
    assertNotice(a.synthetic[0], "sA")
    assertResumeTrigger(a.synthetic[1], "sA")
    assert.equal(b.synthetic.length, 0)

    await a.executionFailed("sB", GLOBAL_ERROR)
  })

  assert.deepEqual(messages.filter((message) => !/switched session/.test(message)), [])
  assert.deepEqual(a.switched, [{ sessionID: "sA", model: ref("a/two") }])
  assert.deepEqual(b.switched, [{ sessionID: "sB", model: ref("a/two") }])
  assert.deepEqual(a.synthetic.map((item) => item.sessionID), ["sA", "sA"])
  assert.deepEqual(b.synthetic.map((item) => item.sessionID), ["sB", "sB"])
  assertResumeTrigger(a.synthetic[1], "sA")
  assertResumeTrigger(b.synthetic[1], "sB")
})

test("a sibling whose old execution fails after a global switch is resumed on the target, not dropped", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))

  await h.executionFailed("c1", GLOBAL_ERROR)
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:two"],
  )
  assert.equal(h.synthetic.length, 2)
  assert.deepEqual(
    syntheticNotices(h).map((item) => item.sessionID),
    ["c1"],
  )
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID),
    ["c1"],
  )
  for (const notice of syntheticNotices(h)) assertNotice(notice, notice.sessionID)

  // Same failure wave: r1's old in-flight execution on a/one fails after the
  // switch. r1 already designates the target, so nothing is switched again;
  // but its execution is over and nothing else would wake it, so it is resumed
  // on the target under a claim, exactly like the session whose failure caused
  // the switch.
  const messages = await captureErrors(async () => {
    await h.executionFailed("r1", GLOBAL_ERROR)
  })
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:two"],
  )
  const resumed = messages.filter((message) => /resuming session r1 on a\/two after the earlier switch from a\/one/.test(message))
  assert.equal(resumed.length, 1, `expected one resume log, got: ${JSON.stringify(messages)}`)
  assert.match(resumed[0], /provider\.no-route/)
  assert.match(resumed[0], /\[scope global\]/)
  assert.match(resumed[0], /\(via execution\.failed\)$/)
  assert.equal(h.synthetic.length, 4, JSON.stringify(h.synthetic))
  assert.deepEqual(
    syntheticNotices(h).map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
  const notice = syntheticNotices(h).find((item) => item.sessionID === "r1")
  assert.match(notice.text, /resumed on a\/two after the earlier switch from a\/one/)
  assert.doesNotMatch(notice.text, /session r1/)
  assert.ok(/provider\.no-route/.test(notice.text))
  assert.ok(/\(via execution\.failed\)$/.test(notice.text))
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
  assertResumeTrigger(syntheticTriggers(h).find((item) => item.sessionID === "r1"), "r1")
  assert.deepEqual(
    h.metadataUpdates.map((item) => `${item.sessionID}:${item.metadata["model-fallback"].claim.state}`),
    ["c1:switching", "c1:switching", "r1:switching"],
  )

  // The switch is no longer pending: a repeated delivery of the same failure
  // must not resume r1 a second time, and logs nothing.
  const repeated = await captureErrors(async () => {
    await h.executionFailed("r1", GLOBAL_ERROR)
  })
  assert.deepEqual(repeated, [])
  assert.equal(h.synthetic.length, 4)

  // r1 runs on the target and really fails there: that is a new failure and
  // walks on, like any other.
  await h.step("r1", ref("a/two"))
  await h.executionFailed("r1", LOCAL_ERROR)
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:three", "r1:two"],
  )
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID),
    ["c1", "r1", "r1"],
  )
})

test("a resumed sibling is left alone when it was archived or moved to another model since the switch", async () => {
  const archived = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await archived.step("r1", ref("a/one"))
  await archived.step("c1", ref("a/one"))
  await archived.executionFailed("c1", GLOBAL_ERROR)
  archived.sessions.get("r1").time = { archived: 123 }
  const archivedMessages = await captureErrors(async () => {
    await archived.executionFailed("r1", GLOBAL_ERROR)
  })
  assert.deepEqual(archivedMessages, [])
  assert.deepEqual(
    archived.synthetic.map((item) => item.sessionID),
    ["c1", "c1"],
    "the archived sibling gets neither a notice nor a trigger",
  )
  assert.deepEqual(
    archived.metadataUpdates.map((item) => item.sessionID),
    ["c1", "c1"],
    "and no claim",
  )

  const moved = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await moved.step("r1", ref("a/one"))
  await moved.step("c1", ref("a/one"))
  await moved.executionFailed("c1", GLOBAL_ERROR)
  // The user moves the sibling elsewhere while its old request is in flight.
  moved.sessions.get("r1").model = ref("b/other")
  const movedMessages = await captureErrors(async () => {
    await moved.executionFailed("r1", GLOBAL_ERROR)
  })
  const skipped = movedMessages.filter((message) => /not resuming session r1/.test(message))
  assert.equal(skipped.length, 1, JSON.stringify(movedMessages))
  assert.match(skipped[0], /it now uses b\/other/)
  assert.match(skipped[0], /after the earlier switch from a\/one to a\/two/)
  assert.deepEqual(
    moved.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:two"],
    "the sibling's own choice is not switched",
  )
  assert.deepEqual(
    moved.synthetic.map((item) => item.sessionID),
    ["c1", "c1"],
  )
  assert.deepEqual(
    moved.metadataUpdates.map((item) => item.sessionID),
    ["c1", "c1"],
  )
})

test("a sibling switched before it was ever tracked is resumed from the model it was switched away from", async () => {
  // r1 has not emitted a step event since the plugin loaded, so the global
  // switch that moves it qualifies it by its explicit model alone.
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three"]] },
    { sessions: [{ id: "r1", model: ref("a/one") }, { id: "c1", parentID: "r1" }] },
  )
  await h.step("c1", ref("a/one"))
  await h.executionFailed("c1", GLOBAL_ERROR)
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:two"],
  )

  // r1's old execution on a/one fails. Its failure must be attributed to
  // a/one (the model recorded with the switch), not to the a/two it designates
  // now; otherwise the whole tree would cascade to a/three.
  const messages = await captureErrors(async () => {
    await h.executionFailed("r1", GLOBAL_ERROR)
  })
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.id}`).sort(),
    ["c1:two", "r1:two"],
  )
  assert.ok(
    messages.some((message) => /resuming session r1 on a\/two after the earlier switch from a\/one/.test(message)),
    JSON.stringify(messages),
  )
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
})

test("a genuine failure of a new execution on the target continues the fallback chain", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two", "b/one", "c/one"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))
  await h.executionFailed("c1", GLOBAL_ERROR)

  // r1's old execution event from the pre-switch model is stale: r1 is already
  // on the target, so nothing is switched, but the dead execution is resumed.
  await captureErrors(async () => {
    await h.executionFailed("r1", GLOBAL_ERROR)
  })
  assert.equal(h.switched.length, 2)
  assert.equal(h.synthetic.length, 4)
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )

  // r1 actually starts a new execution on the target a/two and fails: it walks
  // on to b/one (local scope switches only the failed session).
  await h.step("r1", ref("a/two"))
  await h.executionFailed("r1", LOCAL_ERROR)
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.providerID}/${item.model.id}`).sort(),
    ["c1:a/two", "r1:a/two", "r1:b/one"],
  )
  // Notices: c1's switch, r1's resume, r1's new failure. Triggers: c1, r1 (resume), r1.
  assert.equal(h.synthetic.length, 6)
  assert.equal(syntheticNotices(h).length, 3)
  assert.deepEqual(
    syntheticNotices(h).map((item) => item.sessionID).sort(),
    ["c1", "r1", "r1"],
  )
  assert.equal(syntheticTriggers(h).length, 3)
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID),
    ["c1", "r1", "r1"],
  )

  // The failed session itself keeps walking on subsequent failures too.
  await h.executionFailed("r1", LOCAL_ERROR)
  assert.deepEqual(
    h.switched.map((item) => `${item.sessionID}:${item.model.providerID}/${item.model.id}`).sort(),
    ["c1:a/two", "r1:a/two", "r1:b/one", "r1:c/one"],
  )
  assert.equal(h.synthetic.length, 8)
  assert.equal(syntheticNotices(h).length, 4)
  assert.equal(syntheticTriggers(h).length, 4)
  assert.deepEqual(
    syntheticTriggers(h).map((item) => item.sessionID),
    ["c1", "r1", "r1", "r1"],
  )
})

test("a synthetic call that never resolves does not block retries or later events", async () => {
  const calls = []
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three", "d/one"]] },
    {
      sessions: [{ id: "s1" }],
      synthetic: (input) => {
        calls.push(input)
        return new Promise(() => {})
      },
    },
  )
  await h.step("s1", ref("a/one"))

  // The retry hook path switches and shows one notice, fire-and-forget.
  const event = await withTimeout(
    h.retry({ decision: { retry: false } }),
    500,
    "retry hook was blocked by the session synthetic call",
  )
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("a/two") }])
  assert.equal(calls.length, 1)
  assertNotice(calls[0], "s1")

  // The reactive path calls synthetic for the notice and the resume trigger but
  // is fire-and-forget: never-resolving promises must not block later events.
  await withTimeout(
    h.executionFailed("s1", LOCAL_ERROR),
    500,
    "event loop was blocked by the synthetic resume call",
  )
  assert.deepEqual(h.switched.map((item) => item.model), [ref("a/two"), ref("a/three")])
  assert.equal(calls.length, 3)
  assertNotice(calls[1], "s1")
  assertResumeTrigger(calls[2], "s1")

  await withTimeout(
    h.executionFailed("s1", LOCAL_ERROR),
    500,
    "event loop was blocked by an earlier synthetic resume call",
  )
  assert.deepEqual(h.switched.map((item) => item.model), [ref("a/two"), ref("a/three"), ref("d/one")])
  assert.equal(calls.length, 5)
  assertNotice(calls[3], "s1")
  assertResumeTrigger(calls[4], "s1")
})

test("session.deleted clears the tracked working model", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1", model: ref("a/one") }] },
  )

  await h.step("c1", ref("b/one"))
  await h.emit({ type: "session.deleted", data: { sessionID: "c1" } })

  const event = await h.retry({ sessionID: "r1", decision: { retry: false }, error: GLOBAL_ERROR })

  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
})

test("session.deleted from another location is ignored", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1", model: ref("a/one") }] },
  )

  await h.step("c1", ref("b/one"))
  await h.emit({ type: "session.deleted", location: { directory: "D:/other" }, data: { sessionID: "c1" } })

  const event = await h.retry({ sessionID: "r1", decision: { retry: false }, error: GLOBAL_ERROR })

  // c1's tracked working model is still b/one, so only r1 is switched.
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["r1"],
  )
})

test("a switchModel failure is caught and leaves the decision untouched", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { switchError: "switch failed" },
  )
  await h.step("s1", ref("a/one"))

  const messages = await captureErrors(async () => {
    const event = await h.retry({ decision: { retry: false } })
    assert.deepEqual(event.decision, { retry: false })
  })

  assert.equal(h.switched.length, 0)
  assert.ok(messages.some((message) => /failed to switch session/.test(message)))
})

test("missing event API logs a warning but the retry hook still intercepts failures", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      noEventApi: true,
      sessions: [{ id: "r1" }, { id: "c1", parentID: "r1", model: ref("a/one") }],
    },
  )

  assert.ok(
    h.setupErrors.some((message) =>
      /event API unavailable; working-model tracking and reactive fallback are limited/.test(message),
    ),
    `expected event API warning, got: ${JSON.stringify(h.setupErrors)}`,
  )

  // No step tracking: r1 has no tracked working model, so it falls back to its
  // designated model (none) and is left alone; c1 uses its explicit a/one.
  const event = await h.retry({ sessionID: "c1", decision: { retry: false } })
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["c1"],
  )
})

test("the context and compaction hooks remove the resume trigger and notices", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  const contextHook = h.hooks.get("context")
  const compactionHook = h.hooks.get("compaction")
  assert.equal(typeof contextHook, "function")
  assert.equal(typeof compactionHook, "function")

  const trigger = {
    role: "user",
    content: "[model-fallback] resume",
    metadata: { "model-fallback": { trigger: true } },
  }
  const notice = {
    role: "user",
    content: "model-fallback: switched from a/one to a/two",
    metadata: { "model-fallback": { notice: true } },
  }
  const nonTriggerFlag = {
    role: "user",
    content: "keep me",
    metadata: { "model-fallback": { trigger: false } },
  }
  const otherPluginTrigger = {
    role: "user",
    content: "abort-confirm resume",
    metadata: { "abort-confirm": { trigger: true } },
  }
  const plain = { role: "user", content: "hello" }

  for (const hook of [contextHook, compactionHook]) {
    const event = {
      sessionID: "s1",
      messages: [trigger, notice, plain, nonTriggerFlag, otherPluginTrigger],
    }
    await hook(event)
    assert.deepEqual(event.messages, [plain, nonTriggerFlag, otherPluginTrigger])

    // Without our synthetic messages the array is left untouched.
    const untouched = { sessionID: "s1", messages: [plain, otherPluginTrigger] }
    const originalMessages = untouched.messages
    await hook(untouched)
    assert.equal(untouched.messages, originalMessages)
    assert.deepEqual(untouched.messages, [plain, otherPluginTrigger])
  }
})

test("reactive fallback shows a notice but does not resume an archived failed session", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1", time: { archived: 123 } }] },
  )
  await h.step("s1", ref("a/one"))
  const messages = await captureErrors(async () => {
    await h.executionFailed("s1", LOCAL_ERROR)
  })
  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 1, JSON.stringify(h.synthetic))
  assertNotice(h.synthetic[0], "s1")
  assert.equal(syntheticTriggers(h).length, 0)
  assert.ok(messages.some((message) => /no eligible session/.test(message)), JSON.stringify(messages))
})

test("reactive fallback shows notices but does not resume when the switch fails", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { switchError: "switch rejected" },
  )
  await h.step("s1", ref("a/one"))
  const messages = await captureErrors(async () => {
    await h.executionFailed("s1", LOCAL_ERROR)
  })
  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 2, JSON.stringify(h.synthetic))
  for (const notice of h.synthetic) {
    assertNotice(notice, "s1")
    assert.ok(/\(via execution\.failed\)$/.test(notice.text), notice.text)
    assert.doesNotMatch(notice.text, /session s1/)
  }
  assert.ok(h.synthetic.some((item) => /failed to switch from a\/one to a\/two/.test(item.text)))
  assert.ok(h.synthetic.some((item) => /no eligible session/.test(item.text)))
  assert.equal(syntheticTriggers(h).length, 0)
  assert.ok(
    messages.some(
      (message) => /failed to switch session s1/.test(message) && /\(via execution\.failed\)$/.test(message),
    ),
    JSON.stringify(messages),
  )
})

test("blocked notices reset on session.execution.started and session.deleted, and are tagged per source", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("b/one"))

  const first = await captureErrors(async () => {
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
  })
  assert.equal(first.filter((message) => /not switching from b\/one/.test(message)).length, 1)

  // The reactive path has its own source key, so it notifies once too.
  const reactive = await captureErrors(async () => {
    await h.executionFailed("s1", LOCAL_ERROR)
    await h.executionFailed("s1", LOCAL_ERROR)
  })
  const reactiveWarnings = reactive.filter((message) => /not switching from b\/one/.test(message))
  assert.equal(reactiveWarnings.length, 1, JSON.stringify(reactive))
  assert.match(reactiveWarnings[0], /\(via execution\.failed\)$/)
  assert.equal(syntheticNotices(h).length, 2)
  assert.match(syntheticNotices(h)[0].text, /\(via retry hook\)$/)
  assert.match(syntheticNotices(h)[1].text, /\(via execution\.failed\)$/)

  // A new execution resets the per-session warned set.
  await h.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  const nextExecution = await captureErrors(async () => {
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
  })
  assert.equal(nextExecution.filter((message) => /not switching from b\/one/.test(message)).length, 1)
  assert.equal(syntheticNotices(h).length, 3)

  // session.deleted also resets it.
  await h.emit({ type: "session.deleted", data: { sessionID: "s1" } })
  const afterDelete = await captureErrors(async () => {
    await h.retry({ model: ref("b/one"), decision: { retry: false } })
  })
  assert.equal(afterDelete.filter((message) => /not switching from b\/one/.test(message)).length, 1)
  assert.equal(syntheticNotices(h).length, 4)
})

test("maxHops stops the chain per execution and resets on execution lifecycle events", async () => {
  const models = ["a/one", "a/two", "a/three", "a/four", "a/five", "a/six"]
  const h = await createHarness({ fallbacks: [models], maxHops: 2 }, { models })
  await h.step("s1", ref("a/one"))

  await h.executionFailed("s1", LOCAL_ERROR)
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched.map((item) => item.model.id), ["two", "three"])

  const blocked = await captureErrors(async () => {
    await h.executionFailed("s1", LOCAL_ERROR)
  })
  assert.deepEqual(h.switched.map((item) => item.model.id), ["two", "three"])
  assert.equal(syntheticTriggers(h).length, 2)
  const limitNotice = syntheticNotices(h).at(-1)
  assertNotice(limitNotice, "s1")
  assert.match(limitNotice.text, /not switching from a\/three to a\/four: reached maxHops \(2\)/)
  assert.match(limitNotice.text, /provider\.rate-limit/)
  assert.match(limitNotice.text, /scope local/)
  assert.match(limitNotice.text, /\(via execution\.failed\)$/)
  assert.doesNotMatch(limitNotice.text, /session s1/)
  assert.ok(
    blocked.some(
      (message) =>
        /reached maxHops \(2\)/.test(message) &&
        /provider\.rate-limit/.test(message) &&
        /\(via execution\.failed\)$/.test(message),
    ),
    JSON.stringify(blocked),
  )

  // A new execution gets a fresh hop budget.
  await h.emit({ type: "session.execution.started", data: { sessionID: "s1" } })
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched.map((item) => item.model.id), ["two", "three", "four"])
  await h.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(h.switched.map((item) => item.model.id), ["two", "three", "four", "five"])

  // session.deleted also resets the hop counter.
  const deleted = await createHarness({ fallbacks: [models], maxHops: 1 }, { models })
  await deleted.step("s1", ref("a/one"))
  await deleted.executionFailed("s1", LOCAL_ERROR)
  await captureErrors(async () => {
    await deleted.executionFailed("s1", LOCAL_ERROR)
  })
  assert.deepEqual(deleted.switched.map((item) => item.model.id), ["two"])
  await deleted.emit({ type: "session.deleted", data: { sessionID: "s1" } })
  await deleted.step("s1", ref("a/two"))
  await deleted.executionFailed("s1", LOCAL_ERROR)
  assert.deepEqual(deleted.switched.map((item) => item.model.id), ["two", "three"])
})

test("the default maxHops caps a session at 20 switches", async () => {
  const models = []
  for (let i = 0; i <= 21; i += 1) models.push(`p/m${i}`)
  const h = await createHarness({ fallbacks: [models] }, { models })
  await h.step("s1", ref("p/m0"))

  const messages = await captureErrors(async () => {
    for (let i = 0; i < 21; i += 1) await h.executionFailed("s1", LOCAL_ERROR)
  })
  assert.equal(h.switched.length, 20)
  assert.equal(h.switched.at(-1).model.id, "m20")
  assert.ok(messages.some((message) => /reached maxHops \(20\)/.test(message)), JSON.stringify(messages))
})

test("slow event handling logs a warning with the event type, session id and duration", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  const originalNow = Date.now
  let calls = 0
  Date.now = () => (calls++ === 0 ? 1000 : 6000)
  try {
    const messages = await captureErrors(async () => {
      await h.step("s1", ref("a/one"))
    })
    assert.ok(
      messages.some((message) =>
        /slow event handling for session\.step\.started \(session s1\): 5000ms/.test(message),
      ),
      JSON.stringify(messages),
    )
  } finally {
    Date.now = originalNow
  }
})

test("the event subscription resubscribes after ending and after errors", async () => {
  const bus = createEventBus()
  let calls = 0
  const flaky = {
    subscribe(options) {
      calls += 1
      if (calls === 1) {
        return {
          [Symbol.asyncIterator]() {
            return this
          },
          next: () => Promise.resolve({ done: true, value: undefined }),
          return: () => Promise.resolve({ done: true, value: undefined }),
        }
      }
      if (calls === 2) throw new Error("stream unavailable")
      return bus.subscribe(options)
    },
    emit(event) {
      bus.emit(event)
    },
    idle() {
      return bus.idle()
    },
    get types() {
      return bus.types
    },
    get signal() {
      return bus.signal
    },
  }

  const messages = []
  const original = console.error
  console.error = (...args) => messages.push(args.map(String).join(" "))
  let h
  try {
    h = await createHarness({ fallbacks: [["a/one", "a/two"]] }, { bus: flaky, sessions: [{ id: "s1" }] })
    await withTimeout(
      (async () => {
        while (calls < 3 || !bus.types) await new Promise((resolve) => setTimeout(resolve, 10))
      })(),
      2000,
      "event subscription did not reconnect",
    )
    await h.step("s1", ref("a/one"))
    await h.executionFailed("s1", LOCAL_ERROR)
  } finally {
    if (h) await h.cleanup()
    console.error = original
  }

  assert.equal(calls, 3)
  const allMessages = [...h.setupErrors, ...messages]
  assert.ok(
    allMessages.some((message) => /event subscription ended; resubscribing/.test(message)),
    JSON.stringify(allMessages),
  )
  assert.ok(
    messages.some((message) => /event subscription stopped: stream unavailable; resubscribing/.test(message)),
    JSON.stringify(messages),
  )
  assert.deepEqual(h.switched, [{ sessionID: "s1", model: ref("a/two") }])
})

test("reactive fallback writes a switching claim, refreshes it on success and preserves other metadata", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    {
      sessions: [
        {
          id: "s1",
          metadata: { other: { keep: true }, "model-fallback": { keep: 1 } },
        },
      ],
    },
  )
  await h.step("s1", ref("a/one"))
  await h.executionFailed("s1", LOCAL_ERROR)

  assert.equal(h.metadataUpdates.length, 2, JSON.stringify(h.metadataUpdates))
  const first = h.metadataUpdates[0]
  assert.equal(first.sessionID, "s1")
  assert.deepEqual(first.metadata.other, { keep: true })
  assert.equal(first.metadata["model-fallback"].keep, 1)
  assert.equal(first.metadata["model-fallback"].claim.state, "switching")
  assert.equal(typeof first.metadata["model-fallback"].claim.at, "number")
  const second = h.metadataUpdates[1]
  assert.equal(second.metadata["model-fallback"].claim.state, "switching")
  assert.ok(second.metadata["model-fallback"].claim.at >= first.metadata["model-fallback"].claim.at)
  const stored = h.sessions.get("s1").metadata
  assert.equal(stored["model-fallback"].claim.state, "switching")
  assert.deepEqual(stored.other, { keep: true })

  // The retry hook path never writes a claim.
  const hook = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await hook.step("s1", ref("a/one"))
  const event = await hook.retry({ decision: { retry: false } })
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.equal(hook.metadataUpdates.length, 0)
})

test("reactive fallback writes a declined claim when the fallback cannot continue", async () => {
  const blocked = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await blocked.step("s1", ref("b/one"))
  await blocked.executionFailed("s1", LOCAL_ERROR)
  assert.equal(blocked.metadataUpdates.length, 2)
  assert.equal(blocked.metadataUpdates[0].metadata["model-fallback"].claim.state, "switching")
  assert.equal(blocked.metadataUpdates[1].metadata["model-fallback"].claim.state, "declined")

  const failing = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { switchError: "switch rejected" },
  )
  await failing.step("s1", ref("a/one"))
  await failing.executionFailed("s1", LOCAL_ERROR)
  assert.equal(failing.metadataUpdates.length, 2)
  assert.equal(failing.metadataUpdates[1].metadata["model-fallback"].claim.state, "declined")
})

test("a session this plugin switched publishes a switching claim when its old execution fails; a foreign stale failure writes none", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two", "a/three"]] },
    { sessions: [{ id: "r1" }, { id: "c1", parentID: "r1" }] },
  )
  await h.step("r1", ref("a/one"))
  await h.step("c1", ref("a/one"))
  await h.executionFailed("c1", GLOBAL_ERROR)
  assert.deepEqual(
    h.metadataUpdates.map((item) => `${item.sessionID}:${item.metadata["model-fallback"].claim.state}`),
    ["c1:switching", "c1:switching"],
  )

  // r1 was switched by the same global fallback and is resumed on its failure:
  // the claim tells abort-confirm the failure is handled.
  await h.executionFailed("r1", GLOBAL_ERROR)
  assert.deepEqual(
    h.metadataUpdates.map((item) => `${item.sessionID}:${item.metadata["model-fallback"].claim.state}`),
    ["c1:switching", "c1:switching", "r1:switching"],
  )

  // A session whose model was changed by someone else (a manual switch), with
  // no switch of ours pending, is not ours to resume or to vouch for.
  const foreign = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1", model: ref("b/other") }] },
  )
  await foreign.step("s1", ref("a/one"))
  const messages = await captureErrors(async () => {
    await foreign.executionFailed("s1", GLOBAL_ERROR)
  })
  assert.deepEqual(messages, [])
  assert.equal(foreign.switched.length, 0)
  assert.equal(foreign.synthetic.length, 0)
  assert.equal(foreign.metadataUpdates.length, 0)
})

test("a failing claim write is logged and never blocks reactive fallback", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { updateError: "metadata write rejected" },
  )
  await h.step("s1", ref("a/one"))
  const messages = await captureErrors(async () => {
    await h.executionFailed("s1", LOCAL_ERROR)
    await new Promise((resolve) => setImmediate(resolve))
  })

  assert.equal(h.switched.length, 1)
  assert.equal(h.metadataUpdates.length, 0)
  assert.equal(syntheticNotices(h).length, 1)
  assert.equal(syntheticTriggers(h).length, 1)
  assert.ok(
    messages.some((message) =>
      /could not write fallback claim for session s1: metadata write rejected/.test(message),
    ),
    JSON.stringify(messages),
  )
})

test("cleanup stops the event subscription and disposes the retry, context and compaction hooks", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  await h.cleanup()

  assert.deepEqual(h.disposed, ["retry", "context", "compaction"])
  assert.equal(h.bus.signal?.aborted, true)
  assert.equal(h.hooks.has("retry"), false)
  assert.equal(h.hooks.has("context"), false)
  assert.equal(h.hooks.has("compaction"), false)

  // Events and retries after cleanup are not handled.
  await h.step("s1", ref("a/one"))
  const event = await h.retry({ decision: { retry: false } })
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.switched.length, 0)
})