# opencode-model-fallback

Tiered, purpose-aware model fallback for **OpenCode V2**.

When a model fails (rate limit, outage, provider error), the plugin switches the session to the next available model in your fallback chain and retries the request immediately. Different kinds of work can use different chains: coding can prefer one set of models, writing another, quick questions a cheaper one.

## Features

- **Ordered fallback chain** — strongest models first, then cheaper/free fallbacks, organised into named tiers.
- **Per-purpose model selection** — define a chain for each purpose (`coding`, `writing`, `research`, …) and choose how a purpose is picked:
  - `/model-purpose <purpose>` command (sticky for the session, also switches to that chain's first available model)
  - `promptRules` — infer the purpose from the latest user prompt
  - `agentPurposes` — map an OpenCode agent (e.g. `build`, `plan`) to a purpose
  - `defaultPurpose` — fallback when nothing else matches
- **Manual choice is respected** — a model you picked that is outside the active chain is never overridden. A model inside the chain continues from the next model below it.
- **Availability-aware** — disabled, unlisted, or variant-mismatched (`provider/model#variant`) models are skipped.
- **Cooldowns** — a model that just failed is skipped for `cooldownMs` (default 5 minutes) so other sessions do not immediately fall back into it.
- **Abort-safe** — user cancellations never trigger a model switch.
- **Safe last resort** — when the last model in the chain fails, OpenCode's normal error handling takes over.
- **Zero hardcoded credentials** — everything comes from your OpenCode providers and plugin options.

## Install

### 1. Add the plugin to `opencode.jsonc`

Once the package is published to npm:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-model-fallback"]
}
```

With options:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-model-fallback",
      "options": {
        "tiers": [
          { "name": "strong", "models": ["anthropic/claude-sonnet-4-5", "openai/gpt-5"] },
          { "name": "free", "models": ["opencode/deepseek-v4.1-flash-free", "opencode/big-pickle"] }
        ]
      }
    }
  ]
}
```

### 2. Or use a local clone directly

OpenCode V2 loads local plugin **directories** from the `plugins` array. Clone this repo, install its dependencies, then point OpenCode at the directory:

```powershell
git clone https://github.com/Aftabatcoding/opencode-model-fallback.git
cd opencode-model-fallback
npm install
```

```jsonc
{
  "plugins": [
    {
      "package": "C:/Users/you/opencode-model-fallback",
      "options": {}
    }
  ]
}
```

Relative paths resolve from the config file that contains them. Run `opencode reload` after changing the config.

> **Default chain:** with no `options`, the plugin uses a 10-model chain of free `opencode/*` models (see [Built-in default chain](#built-in-default-chain)). If you use other providers, set `tiers` or `models` to models your account actually exposes. Check with `opencode models`.

## Configuration

All options are optional and are read from the plugin `options` object.

| Option | Type | Description |
| --- | --- | --- |
| `models` | `string[]` | Flat default chain, e.g. `["anthropic/claude-sonnet-4-5", "openai/gpt-5"]`. Overrides `tiers` for the default chain. |
| `tiers` | `Array<string \| { name, models }>` | Ordered default chain, grouped into named tiers. Models inside a tier are tried in order, then the next tier. |
| `purposes` | `Record<string, Array>` | Map of purpose name → chain. Each chain uses the same accepted shapes as `tiers` (plain model array or tier objects). Purpose names are case-insensitive. |
| `agentPurposes` | `Record<string, string>` | Maps an OpenCode agent ID (e.g. `"build"`, `"plan"`) to a purpose name from `purposes`. |
| `promptRules` | `Array<{ purpose, pattern, flags? }>` | Regex rules matched against the latest user prompt. First matching rule wins. `g` and `y` flags are stripped so matching stays deterministic. |
| `defaultPurpose` | `string` | Purpose used when no sticky choice, prompt rule, or agent mapping applies. Falls back to the default chain if the name is missing. |
| `cooldownMs` | `number` | How long a failed model is skipped, in milliseconds. Default `300000` (5 minutes). Set `0` to disable cooldowns. |

### Model references

A model reference is `provider/model`, optionally with a variant: `provider/model#variant`.

```text
anthropic/claude-sonnet-4-5
opencode/deepseek-v4.1-flash-free#high
openrouter/some-model:free
```

Invalid references are ignored and reported on stderr when the plugin loads.

### Example: purposes for coding, writing and quick tasks

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-model-fallback",
      "options": {
        "tiers": [
          { "name": "strong-free", "models": ["opencode/deepseek-v4.1-flash-free"] },
          { "name": "light-free", "models": ["opencode/big-pickle"] }
        ],
        "purposes": {
          "coding": ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "opencode/deepseek-v4.1-flash-free"],
          "writing": ["anthropic/claude-sonnet-4-5", "opencode/muse-ember-1.1-free"],
          "fast": ["opencode/iceman-free", "opencode/big-pickle"]
        },
        "agentPurposes": {
          "build": "coding",
          "plan": "coding"
        },
        "promptRules": [
          { "purpose": "writing", "pattern": "^\\s*(write|draft|rewrite|edit)\\b", "flags": "i" },
          { "purpose": "fast", "pattern": "^\\s*(what is|define|summarize)\\b", "flags": "i" }
        ],
        "defaultPurpose": "coding",
        "cooldownMs": 300000
      }
    }
  ]
}
```

### Purpose resolution order

When a model fails, the active chain is resolved in this order:

1. **Sticky command choice** — set by `/model-purpose <purpose>` for that session.
2. **Prompt rule** — matched against the latest user prompt in the session (cleared when the next prompt does not match any rule).
3. **Agent mapping** — `agentPurposes[agent]` for the agent issuing the request.
4. **`defaultPurpose`** — if configured.
5. **Default chain** — `models`, `tiers`, or the built-in chain.

## `/model-purpose` command

```text
/model-purpose            # list available purposes
/model-purpose coding     # stick this session to "coding" and switch to its first available model
/model-purpose reset      # return to automatic resolution (also accepts "auto")
```

The command reports the result in the session as a synthetic notice. If none of the purpose's models are currently available, the purpose is still set and a notice explains that no switch happened.

## How fallback works

- On a `retry` hook failure, the plugin looks up the failed model's position in the active chain.
  - Not in the chain → nothing happens. Your manual choice is left alone.
  - In the chain → the failed model is marked cooling down, then the next entry after it that is not cooling down and is currently available (listed by OpenCode, enabled, with the requested variant if pinned) is selected.
- If a next model is found, the session switches to it and the failed request is retried immediately (`retry: true, delay: 0`).
- If no next model exists (end of chain, everything else unavailable/cooling down), the plugin leaves OpenCode's normal error handling untouched.
- User aborts are detected from error type/name/message and never trigger a switch.
- Errors from optional APIs are caught and logged; they never disable the core fallback.

## Built-in default chain

Used only when neither `models` nor `tiers` is configured:

| Tier | Models (in order) |
| --- | --- |
| `strong-free` | `opencode/deepseek-v4.1-flash-free`, `opencode/muse-ember-1.1-free`, `opencode/subq-savant-1.4-free`, `opencode/nemotron-3.5-super-vl-free`, `opencode/hy4-flash-free`, `opencode/flint-v1.1-free` |
| `light-free` | `opencode/iceman-free`, `opencode/mimo-v2.6-flash-free`, `opencode/nemotron-3.5-lightning-free`, `opencode/big-pickle` |

These model IDs reflect the free models available in OpenCode at the time of writing; model catalogues change, so override `tiers` with what your `opencode models` lists.

## Development

Requires Node.js 22.18+ (tests run on Node 24 with native TypeScript type stripping).

```powershell
npm install
npm run check   # tsc --noEmit + node --test
```

Project layout:

```text
src/config.ts     option parsing, validation and defaults
src/fallback.ts   pure matching, availability, cooldown and abort helpers
src/index.ts      OpenCode V2 plugin entry (retry hook, prompt hook, /model-purpose command)
test/             node:test suite covering fallback and purpose routing
```

## License

MIT
