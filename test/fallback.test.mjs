import test from "node:test"
import assert from "node:assert/strict"

import plugin from "../src/index.ts"
import { resolveConfig, isInvalidModelMarker } from "../src/config.ts"
import { resolveFallback, sameRef } from "../src/fallback.ts"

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
  const disposed = []
  const bus = createEventBus()
  const setupErrors = []

  const agents = testOptions.agents ?? []

  const ctx = {
    options,
    location: { directory: "C:/work" },
    session: {
      hook: async (name, fn) => {
        hooks.set(name, fn)
        return {
          dispose: () => {
            disposed.push(name)
          },
        }
      },
      switchModel: async (input) => {
        if (testOptions.switchError) throw new Error(testOptions.switchError)
        switched.push(input)
      },
      synthetic: async (input) => {
        if (testOptions.syntheticError) throw new Error(testOptions.syntheticError)
        synthetic.push(input)
      },
      list: async ({ limit = 100, cursor } = {}) => {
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

  async function fail(sessionID, error = { type: "provider.rate-limit", message: "429" }) {
    await emit({ type: "session.execution.failed", data: { sessionID, error } })
  }

  return {
    ctx,
    bus,
    hooks,
    sessions,
    switched,
    synthetic,
    disposed,
    setupErrors,
    cleanup,
    emit,
    step,
    fail,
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
// Core fallback behaviour
// ---------------------------------------------------------------------------

test("a failed model switches to the next chain entry and triggers continuation", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  await h.step("s1", ref("a/one"))
  await h.fail("s1")

  assert.deepEqual(h.switched, [
    { sessionID: "s1", model: { providerID: "a", id: "two" } },
  ])
  assert.equal(h.synthetic.length, 1)
  assert.equal(h.synthetic[0].sessionID, "s1")
  assert.equal(h.synthetic[0].text, "Continue the previous task.")
  assert.equal(h.synthetic[0].description, "Model fallback continuation")
  assert.deepEqual(h.synthetic[0].metadata, {
    source: "model-fallback",
    from: "a/one",
    to: "a/two",
  })
})

test("a fallback may change only the variant of the same model", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one#high", "a/one"]], cooldownMs: 0 },
    { variants: { "a/one": ["default", "high"] } },
  )

  await h.step("s1", ref("a/one#high"))
  await h.fail("s1")

  assert.deepEqual(h.switched, [
    { sessionID: "s1", model: { providerID: "a", id: "one" } },
  ])
  assert.equal(h.synthetic.length, 1)
})

test("a fallback to the exact same reference does not switch", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/one"]], cooldownMs: 0 })

  await h.step("s1", ref("a/one"))
  await h.fail("s1")

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})

test("the last model in a chain does not produce a fallback", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  await h.step("s1", ref("a/two"))
  await h.fail("s1")

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})

test("retry hook preserves the decision and tracks the working model", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  const event = {
    sessionID: "s1",
    agent: "build",
    model: ref("a/one"),
    error: { type: "provider.rate-limit", message: "429" },
    attempt: 2,
    decision: { retry: true, delay: 250 },
  }
  await h.hooks.get("retry")(event)

  assert.deepEqual(event.decision, { retry: true, delay: 250 })
  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)

  // The retry hook recorded a/one as the working model.
  await h.fail("s1")
  assert.equal(h.switched.at(-1).model.id, "two")
})

test("consistent next entries across chains resolve to that model", async () => {
  const h = await createHarness({
    fallbacks: [
      ["b/one", "b/two", "c/one"],
      ["b/two", "c/one"],
    ],
  })

  await h.step("s1", ref("b/two"))
  await h.fail("s1")

  assert.equal(h.switched.length, 1)
  assert.deepEqual(h.switched[0].model, { providerID: "c", id: "one" })
})

test("conflicting next entries do not switch and log a warning", async () => {
  const h = await createHarness({
    fallbacks: [
      ["b/one", "c/one"],
      ["b/one", "null"],
    ],
  })

  const messages = await captureErrors(async () => {
    await h.step("s1", ref("b/one"))
    await h.fail("s1")
  })

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
  assert.ok(
    messages.some(
      (message) =>
        /conflicting fallbacks/.test(message) &&
        /b\/one/.test(message) &&
        /c\/one/.test(message) &&
        /null/.test(message) &&
        /chain 1/.test(message) &&
        /chain 2/.test(message),
    ),
    `expected conflict warning, got: ${JSON.stringify(messages)}`,
  )
})

test("invalid next entries (null / fail / break / empty) never switch", async () => {
  for (const marker of ["null", "fail", "break", "", "  "]) {
    const h = await createHarness({ fallbacks: [["b/one", marker]] })

    await h.step("s1", ref("b/one"))
    await h.fail("s1")

    assert.equal(h.switched.length, 0, `marker ${JSON.stringify(marker)} must not switch`)
    assert.equal(h.synthetic.length, 0)
  }
})

test("an unavailable next entry blocks fallback instead of being skipped", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/missing", "a/two"]] },
    { models: ["a/one", "a/two"] },
  )

  const messages = await captureErrors(async () => {
    await h.step("s1", ref("a/one"))
    await h.fail("s1")
  })

  assert.equal(h.switched.length, 0)
  assert.ok(messages.some((message) => /no available fallback model/.test(message)))
})

test("a model.list failure results in no switch instead of throwing", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { modelListError: "registry unavailable" },
  )

  const messages = await captureErrors(async () => {
    await h.step("s1", ref("a/one"))
    await h.fail("s1")
  })

  assert.equal(h.switched.length, 0)
  assert.ok(messages.some((message) => /could not list models/.test(message)))
})

test("a disabled next entry blocks fallback", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { disabled: ["a/two"] },
  )

  await h.step("s1", ref("a/one"))
  await h.fail("s1")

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
    await h.fail("s1")
    assert.equal(h.switched.length, 1)
    assert.equal(h.switched[0].model.id, "one")

    // a/one's next entry is b/two, which is now cooling.
    await h.step("s1", ref("a/one"))
    await h.fail("s1")
    assert.equal(h.switched.length, 1, "b/two is cooling and must not be selected")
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
  await h.fail("c1")

  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "r1"],
  )
  assert.equal(h.synthetic.length, 1)
  assert.equal(h.synthetic[0].sessionID, "c1")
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
  await h.fail("c1")

  // c1's designated model is b/one, so it is not switched; r1 still is.
  assert.deepEqual(
    h.switched.map((item) => item.sessionID),
    ["r1"],
  )
  assert.equal(h.synthetic.length, 0, "failed session was not switched and not already on the target")
})

test("a variant-only mismatch between working and designated models is left alone", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one#high", "a/two"]], cooldownMs: 0 },
    { sessions: [{ id: "s1", model: ref("a/one") }] },
  )

  await h.step("s1", ref("a/one#high"))
  await h.fail("s1")

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})

test("a failed session whose designated model is already different is not switched or continued", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1", model: ref("b/one") }] },
  )

  await h.step("s1", ref("a/one"))
  await h.fail("s1")

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})

test("continuation still triggers when the designated model already equals the target", async () => {
  const h = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { sessions: [{ id: "s1", model: ref("a/two") }] },
  )

  await h.step("s1", ref("a/one"))
  await h.fail("s1")

  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 1)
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
  await h.fail("c1")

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
  await h.fail("c1")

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
  await h.fail("c3")

  assert.deepEqual(
    h.switched.map((item) => item.sessionID).sort(),
    ["c1", "c2", "c3", "c4", "r1"],
  )
})

// ---------------------------------------------------------------------------
// Failure classification and robustness
// ---------------------------------------------------------------------------

test("non-provider errors and interrupts are ignored", async () => {
  const errors = [
    { type: "tool.execution", message: "tool failed" },
    { type: "permission.denied", message: "denied" },
    { type: "aborted", message: "aborted" },
    { type: "compaction.failed", message: "compaction failed" },
    { type: "output-limit", message: "output limit" },
    { type: "empty-response", message: "empty response" },
  ]

  for (const error of errors) {
    const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
    await h.step("s1", ref("a/one"))
    await h.fail("s1", error)
    assert.equal(h.switched.length, 0, `${error.type} must not switch`)
    assert.equal(h.synthetic.length, 0)
  }

  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })
  await h.step("s1", ref("a/one"))
  await h.emit({ type: "session.execution.interrupted", data: { sessionID: "s1", reason: "user" } })
  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})

test("events from a different location are ignored", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  await h.emit({
    type: "session.step.started",
    location: { directory: "D:/other" },
    data: { sessionID: "s1", model: ref("a/one") },
  })
  await h.emit({
    type: "session.execution.failed",
    location: { directory: "D:/other" },
    data: { sessionID: "s1", error: { type: "provider.rate-limit", message: "429" } },
  })

  assert.equal(h.switched.length, 0)
})

test("switchModel and synthetic failures are caught", async () => {
  const switchFailing = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { switchError: "switch failed" },
  )
  await captureErrors(async () => {
    await switchFailing.step("s1", ref("a/one"))
    await switchFailing.fail("s1")
  })
  assert.equal(switchFailing.switched.length, 0)
  assert.equal(switchFailing.synthetic.length, 0)

  const syntheticFailing = await createHarness(
    { fallbacks: [["a/one", "a/two"]] },
    { syntheticError: "synthetic failed" },
  )
  await captureErrors(async () => {
    await syntheticFailing.step("s1", ref("a/one"))
    await syntheticFailing.fail("s1")
  })
  assert.equal(syntheticFailing.switched.length, 1)
})

test("missing event API logs a warning and disables fallback", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] }, { noEventApi: true })
  assert.ok(h.setupErrors.some((message) => /event API unavailable; fallback disabled/.test(message)))
})

test("cleanup stops the event subscription and disposes the retry hook", async () => {
  const h = await createHarness({ fallbacks: [["a/one", "a/two"]] })

  await h.cleanup()

  assert.deepEqual(h.disposed, ["retry"])
  assert.equal(h.bus.signal?.aborted, true)

  // Events emitted after cleanup are not handled.
  await h.step("s1", ref("a/one"))
  await h.fail("s1")
  assert.equal(h.switched.length, 0)
  assert.equal(h.synthetic.length, 0)
})
