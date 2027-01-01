# opencode-model-fallback

Model fallback chains for **OpenCode V2** with failure-aware agent/session model switching.

When a model call fails, the plugin classifies why the current model cannot continue and moves either just the failed agent or the whole session tree to the next model in your fallback chain. Retryable failures are left to OpenCode's native retries; the plugin switches only when OpenCode will not retry the failure, or after an execution has already failed.

> **Plugin order:** related plugins process hooks in the order they are listed in `plugins`. Configure the order between `model-fallback` and other retry/limit/confirm plugins to match the priority and final say you want.

## How fallback works

- **Retryable failures stay native** — while OpenCode will still retry (`decision.retry === true`), the plugin leaves the retry and its decision completely alone. It never switches based on the attempt number or a reserved-slot threshold; the attempt number is only logged.
- **Switch when OpenCode will not retry** — in the `retry` hook, a provider failure with `decision.retry !== true` immediately runs fallback: the session is switched and `event.decision` becomes `{ retry: true, delay: 0 }`, so OpenCode retries the same step with the same context (messages, tools and system prompt) on the new model. No synthetic "continue" message is sent.
- **Reactive switch after an execution failed** — OpenCode may stop retrying without calling the `retry` hook again (for example after its retry budget is spent), or reject a failure before it reaches the hook (for example TLS certificate failures). For those cases the plugin listens to `session.execution.failed`: for provider failures that are not user aborts it runs the same fallback switch (availability, cooldown, scope and session matching included) and sets the session's model. When the failed session was actually switched, or its designated model is already the target, and the session is not archived, the plugin sends a synthetic `[model-fallback] resume` message (metadata `{ "model-fallback": { trigger: true } }`) without `resume: false`, so the host starts a new execution on the new model and the failed step continues automatically in the same step. Its own `context` and `compaction` hooks remove both the trigger and the fallback notices from model requests and compaction input, so neither the model nor compaction summaries see them. If fallback did not switch (no fallback configured, unavailable/cooling target, conflict, no eligible session, archived session, or a failed switch), no trigger is sent and the failed step is left for the user (for example the abort-confirm dialog). The reactive path never sets a retry decision.
- **A switch never strands a sibling** — a provider-wide switch moves sibling sessions too, but only the session whose failure caused it gets the resume trigger right away. A sibling that still had a request in flight on the old model is resumed the same way, with the same trigger and claim, when that request's execution fails: nothing else would wake it, and its parent would wait for a report that never comes. The sibling is left alone if it was archived or moved to yet another model since the switch.
- **One Location owns each event** — OpenCode has one plugin instance per Location but a global event stream, and `session.execution.failed` carries no `location`. The handler first checks `event.location.directory` when present; otherwise it reads `session.location.directory` via `session.get` and compares it with the instance's own `ctx.location.directory` (Windows paths are compared case-insensitively with normalized slashes, trailing separators, bare drive letters and extended-length prefixes). Events belonging to another directory are ignored without switching, synthetic notices, resume triggers or warnings.
- **Shared state stays in sync** — every successfully switched session is recorded as switched away from the failed model. Only the failed session's tracked working model moves to the target immediately; other switched sessions keep their old tracked working model until a later `session.step.started` or retry hook event shows them actually running on the target. A reactive failure from an execution that started before a switch is recognised by that record (or, for a session never seen running, by the session's current explicit/designated model already differing from the failed model) and never pushes the already-switched session down the chain again. Whose switch it was decides what happens next: a session this plugin switched is resumed on its target (see above); one moved by someone else, such as a manual model change, is left alone. Either way a wave of sibling failures cannot cascade through the chain, while a real failure of a new execution on the target still advances it. When the failed session itself is switched in the retry hook, `event.model` is updated to the target and `event.attempt` is reset to `2` (the first failed attempt of a new model in OpenCode 2.6.x), so downstream retry plugins start a fresh budget for the new model instead of counting the old model's attempts. If the failed session itself was not switched, these event fields are left unchanged.
- **Provider failures only** — only errors whose type starts with `provider.` (for example `provider.rate-limit`, `provider.no-route`, `provider.content-filter`) are handled. Tool, permission, abort, compaction, output-limit and empty-response failures are ignored, as are user aborts.
- **Failure scope** — the provider error type decides how wide the switch is. Request/context-local failures (`provider.rate-limit`, `provider.content-filter`, `provider.invalid-request`, `provider.invalid-output`, `provider.timeout`) switch only the failed agent's session. Provider-wide failures (`provider.no-route`, `provider.transport`, `provider.auth`, `provider.quota`, `provider.free-limit`, `provider.chatgpt-limit`, `provider.go-limit`, `provider.budget-limit`, `provider.model-budget-limit`, `provider.internal`, `provider.unsupported-operation`, `provider.unknown`, `provider.error`) switch the whole session tree. Unknown `provider.*` types default to the provider-wide scope.
- **Chains** — `fallbacks` is an array of chains. Each chain is an ordered array of model references.
- **Next entry only** — when a model fails, the candidate is the entry immediately after the failed model in its chain. The plugin never skips past an entry: if the next entry is unavailable, invalid or cooling down, there is no fallback.
- **Last entry** — a model in the final position of a chain produces no fallback.
- **Conflicts** — if the same failed model appears in non-final positions with different next entries, the result is ambiguous and no switch happens. A warning listing the failed model, the competing candidates and their source chains is written to stderr, once per session/model/reason/source in the current execution (`session.execution.started` resets the warned set), so retry storms do not flood the log.
- **Invalid markers** — `""` (or whitespace), `"null"`, `"fail"` and `"break"` (trimmed, case-insensitive) mean "no model". Used as a next entry they stop fallback at that position. Other malformed references are also treated as "no model" and reported when the plugin loads. All invalid entries count as a single "no model" candidate for conflict detection, so they conflict with any valid model but not with each other.
- **Availability** — the next entry must be listed by OpenCode, enabled, expose the requested `#variant` if one is pinned, and not be cooling down. A model enters cooldown for `cooldownMs` only when a switch actually happens; native retries never cool a model down.
- **Session tree** — for provider-wide failures the plugin starts at the failed session, walks up to the root session and collects the root plus all of its descendants (the main agent and every subagent), listing sessions scoped to `ctx.location.directory` when available. Archived sessions are skipped. For request/context-local failures only the failed session is considered; the session tree is not listed and other agents keep their models.
- **Working vs. designated model** — a session's *working* model is the one used by its most recent request/step. Its *designated* model is its explicit session model, falling back to its agent's configured model, then to the working model. A session is switched only when both its working and designated models equal the failed model, so a model you picked manually is never overwritten. An idle session with no tracked working model is treated as using its designated model.
- **Failed session retry** — in the retry hook, only when the failed session is actually switched, or its designated model already equals the target, does the plugin force `{ retry: true, delay: 0 }`. Other switched sessions simply use the new model on their next request. In the reactive path (`session.execution.failed`), the same condition decides whether the failed session is resumed with a synthetic trigger (see above); the reactive path never sets a retry decision.
- **Fallback hop limit** — each session can switch successfully at most `maxHops` times (default `20`) per execution. The counter resets on `session.execution.started` and `session.deleted`; reaching the limit blocks further chain progress and logs/notices the refusal with the same converged text and source tag as other blocked decisions.
- **Resilient** — failures of optional OpenCode APIs are caught and logged; they never crash the plugin. If the event API is unavailable, working-model tracking and the reactive path are unavailable, but the retry hook still performs fallback. When the event subscription ends normally or errors, the plugin logs a warning and resubscribes with capped exponential backoff (100 ms doubling up to 5 s) until disposed. Event handling that takes more than 1000 ms logs a slow-event warning with the event type, session id and duration.

### Failure scope

| Scope | Provider error types | What is switched |
| --- | --- | --- |
| Local (failed agent only) | `provider.rate-limit`, `provider.content-filter`, `provider.invalid-request`, `provider.invalid-output`, `provider.timeout` | Only the session of the agent that hit the failure. Other agents in the session tree keep their models. |
| Global (whole session tree) | `provider.no-route`, `provider.transport`, `provider.auth`, `provider.quota`, `provider.free-limit`, `provider.chatgpt-limit`, `provider.go-limit`, `provider.budget-limit`, `provider.model-budget-limit`, `provider.internal`, `provider.unsupported-operation`, `provider.unknown`, `provider.error` | Every non-archived session in the failed session's tree whose working and designated models both equal the failed model. |

Local failures are typically caused by the current request or context (a rate limit, a content-policy block, context overflow, an invalid or truncated response, a request timeout). Global failures mean the provider or model itself is unusable (cannot connect, authentication, quota, provider-internal errors). Any `provider.*` type not listed above is treated as global, so new OpenCode error types keep the previous, wider recovery behaviour.

## Logging

All logs use the `model-fallback:` prefix and are written to stderr. Fallback decisions are **also shown as a synthetic notice in the failed session's transcript only** via `session.synthetic` with `description: "model-fallback"`, `metadata: { "model-fallback": { notice: true } }` (so other plugins can recognize and skip these notices) and `resume: false`, so they appear in the TUI / the subagent's own session without starting or resuming an agent turn. When a global switch moves sibling sessions, only the failed session gets the transcript notice; sibling switches are only logged to stderr. A sibling that is resumed later after its old execution fails gets its own notice at that point. Notices and resume triggers are fire-and-forget: `session.synthetic` may wait until a busy session drains, so switching, retry decisions and event handling never wait for it. If `session.synthetic` is unavailable or fails (synchronously or as a rejected promise), the decision is still logged to stderr and a `could not show fallback notice in session <id>` warning is logged.

The reactive path additionally sends the hidden resume trigger `[model-fallback] resume` described above. The plugin's `context` and `compaction` hooks remove every own synthetic message (metadata `{ "model-fallback": { trigger: true } }` or `{ "model-fallback": { notice: true } }`) from model requests and compaction input, so neither the trigger nor the notices enter model context or compaction summaries. If sending that trigger fails, the switch still happens and a `could not resume session <id> after model switch` error is logged to stderr.

Stderr logs keep the full failure detail (error message truncated to 200 characters, including the session id in switch messages). Transcript notices are converged for users: they omit session ids, truncate the raw error message to about 80 characters, and keep the error type (for example `provider.rate-limit`) and scope. Every decision message, on both stderr and the transcript, ends with its source tag: `(via retry hook)` or `(via execution.failed)`. Decision messages include the failure cause (`error.type`, `error.message`), the failure scope (`local` / `global`) and, for failures handled in the retry hook, the retry `attempt`:

- **Switch** — stderr: `switched session <id> from <failed> to <target>; failure: <type>: <message> [scope <scope>] (attempt <n>) (via retry hook)`; transcript: `switched from <failed> to <target>; failure: <type>: <short message> [scope <scope>] (attempt <n>) (via retry hook)`. Reactive switches use the same shape without the attempt suffix and resume the failed session with the hidden trigger. A failed `switchModel` call is logged and, for the failed session, shown with the same failure details.
- **Blocked switch** — one notice per session/model/reason/source in the current execution for: no fallback configured after the model, conflicting fallbacks, invalid next entry, a fallback pointing back to the same model, maxHops reached, an unavailable or cooling target, no eligible session (working and designated models do not both match the failed model), non-provider errors and user aborts. Each notice is logged to stderr and shown in the failed session's transcript with the converged failure details. The per-session warned set is cleared on `session.execution.started` and `session.deleted`, so a new execution reports its failures again while repeated identical failures in one execution (same source) stay suppressed. Blocked switches never send a resume trigger.
- **Native retry** — when the plugin deliberately leaves a retryable failure to OpenCode's native retries, nothing is shown or logged.
- **Reactive switch** — failures observed through `session.execution.failed` produce the same switch or blocked-switch notices, never set a retry decision, and resume the failed session with the hidden trigger only after a successful switch (or when the failed session already designates the target) while it is not archived. A sibling whose old execution fails after an earlier switch of this plugin is logged and noticed as `resumed on <target> after the earlier switch from <failed>; failure: <details>` and resumed with the same trigger; if it was archived or moved to another model since, a `not resuming session <id> ...` line goes to stderr only. Failures from another Location are ignored silently.
- **Hook + reactive double pass (deliberate)** — a failure the retry hook already rejected (a blocked switch, or a `switchModel` call that threw) ends the execution and then reaches the reactive path, which runs the same fallback logic a second time. Read-only lookups (`model.list`, `agent.list`, the session-tree listing) are simply repeated, and a `switchModel` that threw in the hook is retried once: a transient switch error can still be recovered by the second attempt, while a persistent one fails again and the execution stays failed. There is no loop — a failed switch never sends a resume trigger and never counts toward `maxHops`. Duplicate notices from the two passes are expected and distinguishable by their `(via retry hook)` / `(via execution.failed)` source tags.

### Cross-plugin metadata contract

On the reactive (`session.execution.failed`) path only, the plugin publishes a claim in the session metadata under the key `model-fallback`:

```json
{ "model-fallback": { "claim": { "state": "switching", "at": 1700000000000 } } }
```

`state` is `"switching"` or `"declined"` and `at` is epoch milliseconds. Before calling fallback the plugin immediately writes `switching` fire-and-forget via `session.update` (a read-modify-write from the loaded session snapshot that preserves other metadata keys); after fallback returns, it refreshes the claim to `switching` when the failed session was switched or will be retried on the target, and rewrites it to `declined` otherwise (including when fallback returned no outcome). A sibling resumed after an earlier switch of this plugin publishes a single `switching` claim before the trigger is sent. The retry hook path never writes a claim. Claims are not cleared explicitly; both plugins treat a claim older than `CLAIM_TTL_MS = 30_000` as absent. Changing the key, shape or TTL must be synchronized with the `abort-confirm` plugin.

The claim is the only handoff signal between the two plugins. abort-confirm does not infer a takeover from the session's model having changed: a provider failure without a fresh `switching` claim is treated as unhandled and the user is asked. So every `session.execution.failed` this plugin recovers from must publish the claim, including the sibling resume above; a stale failure of a session moved by someone else publishes none and is therefore left to the user.

Known limitation: session metadata is read-modify-written without a transaction, so concurrent writes of different keys by other plugins can theoretically overwrite each other. The worst case in the safe direction is a lost claim, in which the peer plugin simply shows its dialog as usual.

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
        "cooldownMs": 300000,
        "maxHops": 20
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
| `maxHops` | `number` | Positive integer limit on successful fallback switches per session per execution. Default `20`. The counter resets on `session.execution.started` and `session.deleted`. |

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

Type checking uses the local TypeScript compiler:

```powershell
node node_modules/typescript/bin/tsc --noEmit
```

## License

MIT
