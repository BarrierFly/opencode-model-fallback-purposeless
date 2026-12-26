# opencode-model-fallback

Model fallback chains for **OpenCode V2** with session-wide model switching.

When a model call fails and OpenCode can no longer retry, the plugin moves the session tree to the next model in your fallback chain and continues the task automatically.

## How fallback works

- **Terminal failures only** — the plugin listens for `session.execution.failed` events whose error type starts with `provider.` (for example `provider.rate-limit`, `provider.no-route`, `provider.content-filter`). Tool, permission, abort, compaction, output-limit and empty-response failures are ignored, as are user interrupts (`session.execution.interrupted`).
- **Retries are untouched** — OpenCode retries as it normally would. The plugin observes the `retry` hook only to track which model a session is actually using; it never changes the retry decision.
- **Chains** — `fallbacks` is an array of chains. Each chain is an ordered array of model references.
- **Next entry only** — when a model fails, the candidate is the entry immediately after the failed model in its chain. The plugin never skips past an entry: if the next entry is unavailable, invalid or cooling down, there is no fallback.
- **Last entry** — a model in the final position of a chain produces no fallback.
- **Conflicts** — if the same failed model appears in non-final positions with different next entries, the result is ambiguous and no switch happens. A warning listing the failed model, the competing candidates and their source chains is written to stderr.
- **Invalid markers** — `""` (or whitespace), `"null"`, `"fail"` and `"break"` (trimmed, case-insensitive) mean "no model". Used as a next entry they stop fallback at that position. Other malformed references are also treated as "no model" and reported when the plugin loads. All invalid entries count as a single "no model" candidate for conflict detection, so they conflict with any valid model but not with each other.
- **Availability** — the next entry must be listed by OpenCode, enabled, expose the requested `#variant` if one is pinned, and not be cooling down. A failed model enters cooldown for `cooldownMs`.
- **Session tree** — the plugin starts at the failed session, walks up to the root session and collects the root plus all of its descendants (the main agent and every subagent). Archived sessions are skipped.
- **Working vs. designated model** — a session's *working* model is the one used by its most recent request/step. Its *designated* model is its explicit session model, falling back to its agent's configured model, then to the working model. A session is switched only when both its working and designated models equal the failed model, so a model you picked manually is never overwritten. An idle session with no tracked working model is treated as using its designated model.
- **Automatic continuation** — after switching, the failed session receives a synthetic "Continue the previous task." input so the next request uses the new model. Continuation is skipped if the failed session was not switched and its designated model is not already the target model.
- **Resilient** — failures of optional OpenCode APIs are caught and logged; they never crash the plugin or stop event processing.

## Install locally

Clone the repository to a local directory:

```powershell
git clone https://github.com/BarrierFly/opencode-model-fallback-purposeless.git
```

Point OpenCode at that directory in `opencode.jsonc` and configure `options.fallbacks`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "C:/Users/you/opencode-model-fallback-purposeless",
      "options": {
        "fallbacks": [
          ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "opencode/deepseek-v4.1-flash-free"],
          ["openai/gpt-5", "opencode/deepseek-v4.1-flash-free"],
          ["opencode/iceman-free", "opencode/big-pickle"]
        ],
        "cooldownMs": 300000
      }
    }
  ]
}
```

Relative paths resolve from the config file that contains them. Apply changes with:

```powershell
opencode reload
```

OpenCode supplies the `@opencode/plugin` runtime, so the plugin needs no separate runtime install.

## Configuration

All options live in the plugin `options` object.

| Option | Type | Description |
| --- | --- | --- |
| `fallbacks` | `string[][]` | Array of fallback chains. Each chain is an ordered array of model references. A flat array of strings is accepted as a single chain. |
| `cooldownMs` | `number` | How long a failed model is skipped, in milliseconds. Default `300000` (5 minutes). Set `0` to disable cooldowns. |

If `fallbacks` is omitted or empty, the plugin loads but performs no fallback.

### Model references

A model reference is `provider/model`, optionally with a variant: `provider/model#variant`.

```text
anthropic/claude-sonnet-4-5
opencode/deepseek-v4.1-flash-free#high
openrouter/some-model:free
```

### Invalid entries

Use one of these as an entry to stop fallback:

```text
""  "null"  "fail"  "break"
```

They are matched after trimming and ignoring case. For example, `["a/one", "null"]` means a failing `a/one` has no fallback.

### Conflict example

```jsonc
"fallbacks": [
  ["a/one", "b/one"],
  ["a/one", "c/one"]
]
```

Here `a/one` maps to both `b/one` and `c/one`. Because the next entry is ambiguous, the plugin logs a warning and does not switch when `a/one` fails. Keep the next entry consistent across chains, for example:

```jsonc
"fallbacks": [
  ["a/one", "b/one", "c/one"],
  ["a/one", "b/one"]
]
```

Both chains then agree that `a/one` falls back to `b/one`.

## Development

Requires Node.js 22.18+.

Install the dependencies listed in `package.json` with your package manager, then run the test suite:

```powershell
node --test
```

## License

MIT
