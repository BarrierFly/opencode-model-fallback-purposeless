import test from "node:test"
import assert from "node:assert/strict"

import plugin from "../src/index.ts"
import { resolveConfig } from "../src/config.ts"

const DEFAULT_AVAILABLE = [
  "opencode/deepseek-v4.1-flash-free",
  "opencode/muse-ember-1.1-free",
  "opencode/subq-savant-1.4-free",
  "opencode/nemotron-3.5-super-vl-free",
  "opencode/hy4-flash-free",
  "opencode/flint-v1.1-free",
  "opencode/iceman-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/nemotron-3.5-lightning-free",
  "opencode/big-pickle",
  "a/one",
  "a/two",
  "a/three",
  "b/other",
  "c/one",
  "c/two",
  "w/one",
  "w/two",
  "f/one",
  "f/two",
  "d/one",
  "d/two",
]

async function createHarness(options = {}, testOptions = {}) {
  const availableModels = testOptions.models ?? DEFAULT_AVAILABLE
  const disabled = new Set(testOptions.disabled ?? [])
  const variantMap = testOptions.variants ?? {}
  const hooks = new Map()
  const switched = []
  const notices = []
  const commands = new Map()
  const disposed = []

  const ctx = {
    options,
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
        notices.push(input)
      },
    },
    model: {
      list: async () => {
        if (testOptions.listError) throw new Error(testOptions.listError)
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
    command: {
      transform: async (callback) => {
        if (testOptions.commandError) throw new Error(testOptions.commandError)
        const editor = {
          add: (definition) => {
            commands.set(definition.name, definition)
          },
        }
        callback(editor)
        return {
          dispose: () => {
            disposed.push("command")
          },
        }
      },
    },
  }

  const cleanup = await plugin.setup(ctx)
  assert.equal(typeof cleanup, "function", "setup should return a cleanup function")

  async function fire(model, fireOptions = {}) {
    const event = {
      sessionID: fireOptions.sessionID ?? "s1",
      agent: fireOptions.agent ?? "build",
      model,
      error: fireOptions.error ?? { type: "provider.rate-limit", message: "429" },
      attempt: 2,
      decision: { retry: false },
    }
    const before = switched.length
    await hooks.get("retry")(event)
    return {
      model: switched.length > before ? switched.at(-1).model : null,
      event,
    }
  }

  async function prompt(sessionID, text) {
    const hook = hooks.get("prompt")
    assert.ok(hook, "prompt hook should be registered")
    await hook({ sessionID, prompt: { text } })
  }

  async function runCommand(sessionID, text) {
    const command = commands.get("model-purpose")
    assert.ok(command, "/model-purpose command should be registered")
    await command.execute({ sessionID, prompt: { text }, delivery: "queue" })
  }

  return { fire, prompt, runCommand, switched, notices, commands, disposed, hooks, cleanup }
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
// Core fallback behaviour
// ---------------------------------------------------------------------------

test("built-in defaults fall forward through the free chain", async () => {
  const h = await createHarness()

  let r = await h.fire({ providerID: "opencode", id: "deepseek-v4.1-flash-free" })
  assert.equal(r.model.id, "muse-ember-1.1-free")
  assert.deepEqual(r.event.decision, { retry: true, delay: 0 })

  r = await h.fire({ providerID: "opencode", id: "muse-ember-1.1-free" })
  assert.equal(r.model.id, "subq-savant-1.4-free")

  r = await h.fire({ providerID: "opencode", id: "big-pickle" })
  assert.equal(r.model, null)
  assert.deepEqual(r.event.decision, { retry: false })
})

test("custom tiers and models shorthand are respected", async () => {
  const a = await createHarness({ models: ["a/one", "a/two"] })
  let r = await a.fire({ providerID: "a", id: "one" })
  assert.equal(r.model.id, "two")

  const b = await createHarness({
    tiers: [
      { name: "flagship", models: ["a/one"] },
      { name: "fallback", models: ["a/two", "a/three"] },
    ],
  })
  r = await b.fire({ providerID: "a", id: "one" })
  assert.equal(r.model.id, "two")
  r = await b.fire({ providerID: "a", id: "two" })
  assert.equal(r.model.id, "three")
})

test("manual choice outside the active chain is never overridden", async () => {
  const h = await createHarness({ models: ["a/one", "a/two"] })
  const r = await h.fire({ providerID: "b", id: "other" })
  assert.equal(r.model, null)
  assert.deepEqual(r.event.decision, { retry: false })
  assert.equal(h.switched.length, 0)
})

test("manual choice inside the chain continues below that model", async () => {
  const h = await createHarness({ models: ["a/one", "a/two", "a/three"] })
  const r = await h.fire({ providerID: "a", id: "two" })
  assert.equal(r.model.id, "three")
  assert.equal(h.switched.length, 1)
})

test("variants are matched and missing pinned variants are skipped", async () => {
  const h = await createHarness(
    { models: ["a/one#high", "a/two#missing", "a/three"] },
    { variants: { "a/one": ["high"], "a/two": ["default"], "a/three": ["default"] } },
  )

  let r = await h.fire({ providerID: "a", id: "one", variant: "high" })
  assert.equal(r.model.id, "three", "a/two#missing must be skipped")

  r = await h.fire({ providerID: "a", id: "one", variant: "low" })
  assert.equal(r.model, null, "a different variant is out-of-chain and untouched")
})

test("failed models cool down and are skipped by later failures", async () => {
  const h = await createHarness({ models: ["a/one", "a/two", "a/three"], cooldownMs: 60_000 })

  let r = await h.fire({ providerID: "a", id: "two" })
  assert.equal(r.model.id, "three")

  r = await h.fire({ providerID: "a", id: "one" })
  assert.equal(r.model.id, "three", "cooled-down a/two should be skipped")
})

test(
  "cooldowns expire",
  withNow({ value: 1_000_000 }, async () => {
    const h = await createHarness({ models: ["a/one", "a/two", "a/three"], cooldownMs: 60_000 })

    let r = await h.fire({ providerID: "a", id: "two" })
    assert.equal(r.model.id, "three")

    r = await h.fire({ providerID: "a", id: "one" })
    assert.equal(r.model.id, "three")

    Date.now = () => 1_000_000 + 60_001
    r = await h.fire({ providerID: "a", id: "one" })
    assert.equal(r.model.id, "two", "cooldown elapsed so a/two is selectable again")
  }),
)

test("cooldownMs: 0 disables cooldown", async () => {
  const h = await createHarness({ models: ["a/one", "a/two", "a/three"], cooldownMs: 0 })
  let r = await h.fire({ providerID: "a", id: "two" })
  assert.equal(r.model.id, "three")
  r = await h.fire({ providerID: "a", id: "one" })
  assert.equal(r.model.id, "two")
})

test("user aborts never trigger a model switch", async () => {
  for (const error of [
    { type: "MessageAbortedError", message: "The operation was aborted." },
    { type: "provider.error", message: "Request cancelled by user" },
    { type: "provider.error", message: "aborted by user" },
  ]) {
    const h = await createHarness({ models: ["a/one", "a/two"] })
    const r = await h.fire({ providerID: "a", id: "one" }, { error })
    assert.equal(r.model, null)
    assert.equal(h.switched.length, 0)
  }
})

test("disabled, unavailable and missing models are skipped", async () => {
  const h = await createHarness(
    { models: ["a/one", "a/missing", "a/two", "a/three"] },
    { models: ["a/one", "a/two", "a/three"], disabled: ["a/two"] },
  )
  const r = await h.fire({ providerID: "a", id: "one" })
  assert.equal(r.model.id, "three", "a/missing is not listed and a/two is disabled")
})

test("the last model in the chain leaves the error to OpenCode", async () => {
  const h = await createHarness({ models: ["a/one", "a/two"] })
  const r = await h.fire({ providerID: "a", id: "two" })
  assert.equal(r.model, null)
  assert.deepEqual(r.event.decision, { retry: false })
})

test("a failing switchModel leaves the retry decision untouched", async () => {
  const h = await createHarness(
    { models: ["a/one", "a/two"] },
    { switchError: "switch failed" },
  )
  const r = await h.fire({ providerID: "a", id: "one" })
  assert.equal(r.model, null)
  assert.deepEqual(r.event.decision, { retry: false })
})

test("model.list failures fall back to no switch instead of throwing", async () => {
  const h = await createHarness(
    { models: ["a/one", "a/two"] },
    { listError: "registry unavailable" },
  )
  const r = await h.fire({ providerID: "a", id: "one" })
  assert.equal(r.model, null)
  assert.deepEqual(r.event.decision, { retry: false })
})

// ---------------------------------------------------------------------------
// Purpose-aware routing
// ---------------------------------------------------------------------------

const PURPOSE_OPTIONS = {
  models: ["d/one", "d/two"],
  purposes: {
    coding: ["c/one", "c/two"],
    writing: ["w/one", "w/two"],
    fast: ["f/one", "f/two"],
  },
  agentPurposes: {
    build: "coding",
  },
}

test("agentPurposes selects a chain for the agent issuing the request", async () => {
  const h = await createHarness(PURPOSE_OPTIONS)

  let r = await h.fire({ providerID: "c", id: "one" }, { agent: "build" })
  assert.equal(r.model.providerID, "c")
  assert.equal(r.model.id, "two")

  // The same failing model under another agent is outside that purpose's chain.
  r = await h.fire({ providerID: "c", id: "one" }, { agent: "plan" })
  assert.equal(r.model, null)
})

test("purpose resolution: prompt rule overrides agent mapping", async () => {
  const h = await createHarness({
    ...PURPOSE_OPTIONS,
    promptRules: [{ purpose: "writing", pattern: "^\\s*write\\b", flags: "i" }],
  })

  await h.prompt("s1", "Write a launch post")
  const r = await h.fire({ providerID: "w", id: "one" }, { agent: "build" })
  assert.equal(r.model.id, "two")
})

test("purpose resolution: prompt rule clears when the next prompt does not match", async () => {
  const h = await createHarness({
    ...PURPOSE_OPTIONS,
    promptRules: [{ purpose: "writing", pattern: "^\\s*write\\b", flags: "i" }],
  })

  await h.prompt("s1", "write a poem")
  let r = await h.fire({ providerID: "d", id: "one" }, { agent: "build" })
  assert.equal(r.model, null, "with writing active, default chain model is out-of-chain")

  await h.prompt("s1", "fix the failing test")
  r = await h.fire({ providerID: "d", id: "one" }, { agent: "general" })
  assert.equal(r.model.id, "two", "writing purpose cleared; default chain applies again")

  // Verify the same clearing behavior without any agent mapping or default purpose.
  const h2 = await createHarness({
    models: ["d/one", "d/two"],
    purposes: { writing: ["w/one", "w/two"] },
    promptRules: [{ purpose: "writing", pattern: "^write\\b" }],
  })
  await h2.prompt("s2", "write a poem")
  r = await h2.fire({ providerID: "d", id: "one" }, { agent: "build", sessionID: "s2" })
  assert.equal(r.model, null)
  await h2.prompt("s2", "fix the failing test")
  r = await h2.fire({ providerID: "d", id: "one" }, { agent: "build", sessionID: "s2" })
  assert.equal(r.model.id, "two")
})

test("purpose resolution: defaultPurpose is used when nothing else matches", async () => {
  const h = await createHarness({
    ...PURPOSE_OPTIONS,
    defaultPurpose: "fast",
  })

  const r = await h.fire({ providerID: "f", id: "one" }, { agent: "general" })
  assert.equal(r.model.id, "two")

  const r2 = await h.fire({ providerID: "c", id: "one" }, { agent: "general" })
  assert.equal(r2.model, null, "coding chain does not apply without an agent mapping")
})

test("purpose resolution: sticky /model-purpose overrides prompt and agent", async () => {
  const h = await createHarness({
    ...PURPOSE_OPTIONS,
    promptRules: [{ purpose: "writing", pattern: "^write\\b" }],
    defaultPurpose: "fast",
  })

  await h.prompt("s1", "write a poem")
  await h.runCommand("s1", "coding")

  let r = await h.fire({ providerID: "c", id: "one" }, { agent: "build" })
  assert.equal(r.model.id, "two")

  r = await h.fire({ providerID: "w", id: "one" }, { agent: "build" })
  assert.equal(r.model, null, "writing chain is no longer active")
})

test("/model-purpose switches to the first available model and notifies", async () => {
  const h = await createHarness(
    {
      ...PURPOSE_OPTIONS,
      purposes: {
        ...PURPOSE_OPTIONS.purposes,
        // top model is not listed as available, so the second model must be chosen
        broken: ["a/missing", "a/one"],
      },
    },
  )

  await h.runCommand("s1", "coding")
  assert.deepEqual(h.switched.at(-1), {
    sessionID: "s1",
    model: { providerID: "c", id: "one" },
  })
  assert.match(h.notices.at(-1).text, /purpose set to "coding"/)
  assert.match(h.notices.at(-1).text, /c\/one/)

  await h.runCommand("s1", "broken")
  assert.equal(h.switched.at(-1).model.id, "one", "unavailable first model should be skipped")
})

test("/model-purpose reports help, unknown purposes and resets", async () => {
  const h = await createHarness(PURPOSE_OPTIONS)

  await h.runCommand("s1", "")
  assert.match(h.notices.at(-1).text, /Available purposes: coding, writing, fast/)

  const before = h.switched.length
  await h.runCommand("s1", "nope")
  assert.equal(h.switched.length, before)
  assert.match(h.notices.at(-1).text, /Unknown purpose "nope"/)

  await h.runCommand("s1", "coding")
  await h.runCommand("s1", "reset")
  assert.match(h.notices.at(-1).text, /reset to automatic/i)

  const r = await h.fire({ providerID: "c", id: "one" }, { agent: "plan" })
  assert.equal(r.model, null, "sticky purpose was cleared")
})

test("/model-purpose handles a purpose whose models are all unavailable", async () => {
  const h = await createHarness(
    { purposes: { coding: ["a/missing", "b/missing"] } },
    { models: DEFAULT_AVAILABLE },
  )
  await h.runCommand("s1", "coding")
  assert.equal(h.switched.length, 0)
  assert.match(h.notices.at(-1).text, /no model in its chain is currently available/i)
})

// ---------------------------------------------------------------------------
// Robustness
// ---------------------------------------------------------------------------

test("optional prompt hook or command failures do not disable core fallback", async () => {
  const options = {
    models: ["a/one", "a/two"],
    purposes: { writing: ["w/one", "w/two"] },
    promptRules: [{ purpose: "writing", pattern: "^write\\b" }],
  }

  const h = await createHarness(options, { commandError: "command API unavailable" })
  const r = await h.fire({ providerID: "a", id: "one" })
  assert.equal(r.model.id, "two")
})

test("cleanup disposes every registered hook and command", async () => {
  const h = await createHarness({
    models: ["a/one", "a/two"],
    purposes: { writing: ["w/one", "w/two"] },
    promptRules: [{ purpose: "writing", pattern: "^write\\b" }],
  })
  await h.cleanup()
  assert.deepEqual(h.disposed.sort(), ["command", "prompt", "retry"])
})

test("resolveConfig handles malformed options with warnings instead of throwing", () => {
  const result = resolveConfig({
    tiers: ["a/one", "not-a-ref", { name: "T", models: ["a/two", 42] }],
    purposes: {
      coding: ["c/one", "bad"],
      empty: [],
      " Writing ": ["w/one"],
    },
    agentPurposes: { build: "coding", " ": "coding", plan: "" },
    promptRules: [
      { purpose: "writing", pattern: "^write\\b", flags: "gi" },
      { purpose: "unknown", pattern: "x" },
      { purpose: "writing", pattern: "[" },
      "nope",
    ],
    defaultPurpose: "missing",
    cooldownMs: -5,
  })

  assert.deepEqual(
    result.config.defaultChain.map((entry) => `${entry.ref.providerID}/${entry.ref.id}`),
    ["a/one", "a/two"],
  )
  assert.equal(result.config.defaultChain[1].tier, "T")
  assert.deepEqual([...result.config.purposes.keys()], ["coding", "writing"])
  assert.equal(result.config.agentPurposes.size, 1)
  assert.equal(result.config.promptRules.length, 1)
  assert.equal(result.config.promptRules[0].flags, "i")
  assert.equal(result.config.defaultPurpose, "missing")
  assert.equal(result.config.cooldownMs, 5 * 60 * 1000)
  assert.ok(result.warnings.length >= 7, `expected warnings, got ${result.warnings.length}`)
})

test("resolveConfig uses built-in defaults when no chain is configured", () => {
  const result = resolveConfig(undefined)
  assert.ok(result.config.defaultChain.length > 0)
  assert.equal(result.warnings.length, 0)
})
