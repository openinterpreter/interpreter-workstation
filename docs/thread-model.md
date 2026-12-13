# Thread model and reasoning effort

A saved thread keeps the model and reasoning effort it was started with. This
page explains where those values come from, how an operator changes them on an
existing thread without replacing the thread or its Goal, and how to verify the
change. Runtime source paths below are relative to `codex-rs/` in the bundled
Open Interpreter runtime.

## Where a thread's model comes from

1. **Thread settings.** Each thread stores its own model and effort. When a
   thread is loaded, `thread/read` reports the session's current configured
   values; otherwise the latest persisted ones (`Thread.model` and
   `Thread.reasoningEffort`, `app-server-protocol/src/protocol/v2/thread_data.rs`).
2. **Thread start.** A new thread takes the model and effort from the
   `thread/start` request, or from the host configuration default.
3. **Resume.** Workstation resumes a saved thread without a model
   (`resumeThread` in `src/lib/codex/app-server-client.ts`), so the thread
   keeps its stored model.

Changing the host default therefore affects **new threads only**. An existing
thread changes only through `thread/settings/update`.

## Changing an existing thread

The runtime's experimental `thread/settings/update`
(`ThreadSettingsUpdateParams`, `app-server-protocol/src/protocol/v2/thread.rs`)
changes a loaded thread's settings for its subsequent turns. Workstation sends
only `threadId`, `model` and `effort`. The change:

- applies from the **next turn**; an active turn keeps the settings it started
  with and is not interrupted;
- starts no turn, submits no input, and leaves the input queue and the Goal
  unchanged;
- requires a loaded thread (`load_thread` in
  `app-server/src/request_processors/turn_processor.rs` refuses an unloaded
  one with `thread not found`); see [Threads that are not loaded](#threads-that-are-not-loaded);
- is acknowledged once queued (`thread_settings_update_inner`,
  `turn_processor.rs`); Workstation reads the thread back before it reports
  success;
- is reversible with another update.

The effort is always sent. A model's catalogue default is never relied on:
for example, the default effort of `gpt-6.1-sol` is `low`.

### Operator routes

Both routes use the same guard as the cold caller bind: the
`WORKSTATION_WAKE_TOKEN` bearer, a loopback caller, and never a relayed
request.

`GET /api/agent/threads/:threadId/model` reads metadata only (no turns):

```json
{ "threadId": "…", "model": "gpt-5.6-luna", "reasoningEffort": "max",
  "modelProvider": "openai", "status": "idle",
  "target": "gpt-6.3-astra", "offered": ["gpt-6.1-sol", "gpt-6.3-astra"] }
```

`target` is the recommended model; `offered` lists the models in the runtime's
model list for the thread's provider that meet the floor. A daily check can
report current, target and offered for every thread without opening a
transcript.

`POST /api/agent/threads/:threadId/model`:

```json
{ "model": "gpt-6.1-sol", "reasoningEffort": "medium",
  "expected": { "model": "gpt-5.6-luna", "reasoningEffort": "max" } }
```

Optional: `"allowUnlisted": true` (see below) and `"loadIfUnloaded": true`
(see [Threads that are not loaded](#threads-that-are-not-loaded)).

| Result | Status | `code` |
| --- | --- | --- |
| Missing `model`, `reasoningEffort` or `expected` | 400 | `model_required`, `reasoning_effort_required`, `expected_required` |
| Model below the floor | 422 | `model_below_floor` |
| Thread ephemeral or archived | 409 | `thread_ephemeral`, `thread_archived` |
| Thread not loaded and `loadIfUnloaded` not set | 409 | `thread_not_loaded` |
| Not loaded, and its Goal is active | 409 | `goal_active_unloaded` |
| Not loaded, and the runtime queue holds input or the status changed | 409 | `thread_not_idle` |
| `expected` differs from the stored values | 409 | `expected_mismatch` (body has `current`) |
| Model not in the runtime's list | 422 | `model_not_offered` (body has `offered`) |
| Effort not supported by the model | 422 | `reasoning_effort_not_supported` |
| Runtime refusal | 502 | `runtime_error` (body has the runtime's `code`, `message`, `data`) |
| Accepted but not reported back within 5 s | 502 | `settings_not_applied` |
| Changed, or already equal (no runtime call) | 200 | — |

A success returns
`{threadId, previous:{model,reasoningEffort}, current:{model,reasoningEffort}, appliesFrom:"next_turn"}`
and logs one line:
`[thread-model] threadId=… from=<model>/<effort> to=<model>/<effort>`.

The floor and target are single constants in `server/utils/threadModel.ts`:
GPT-6.1 in Sol, Luna or Terra, or GPT-6.2 and later in Sol, Luna, Terra or Astra
(`^gpt-6\.1-(sol|luna|terra)$`, `^gpt-6\.[2-9](\.\d+)?-(sol|luna|terra|astra)$`, `^gpt-[7-9](\.\d+)*-(sol|luna|terra|astra)$`);
the target is `gpt-6.3-astra`. Both routes are also exposed on the enrolled
peer router (`GET/POST /api/interpreter-peer/threads/:threadId/model`) behind
`thread-model:read` and `thread-model:update` scope verification.

The compare-and-set is checked by Workstation against a fresh read; the
runtime method has no expected-value field. Use one writer per thread.

### Threads that are not loaded

After a service or runtime restart a thread stays unloaded until its next
input, and the runtime refuses `thread/settings/update` on it. The supported
sequence while the service is running is one call with `"loadIfUnloaded": true`:

1. The route checks the request, the floor, the compare-and-set and the model
   list first; a refusal loads nothing.
2. It refuses to load when the thread's Goal is **active** (`goal_active_unloaded`)
   or the runtime's own queue holds input (`thread_not_idle`). Loading makes
   the thread idle, and the runtime then starts an active Goal's continuation
   and dispatches queued input at once, on the old model.
3. It loads the thread through the ordinary existing-thread resume
   (`CodexService.resumeThread` with no caller flags). That path always gives
   the thread the scoped shell policy described in
   [Thread wake sources](wake-sources.md) and never loads it unscoped. No input
   is submitted and no turn is started.
4. It re-reads the thread, requires the same model and effort, applies the
   update and reads it back. The response carries `"loaded": true`.

For an unloaded thread whose Goal is active: pause the Goal, make this call,
then resume the Goal, so that its next turn already uses the new model.

### Models outside the runtime's list

By default an allowlisted model that the runtime does not list is refused with
`model_not_offered`; nothing is substituted. With `"allowUnlisted": true` the
model is sent as requested, and the effort is checked only against the
runtime's effort names. What the runtime then does:

- **The update is accepted.** Model metadata is looked up by longest slug
  prefix among catalogue entries; with no match the runtime uses generic
  fallback metadata and logs `Unknown model … fallback model metadata`
  (`construct_model_info_from_candidates`,
  `models-manager/src/manager.rs:905-923`; `model_info_from_slug`,
  `models-manager/src/model_info.rs:102`). Fallback metadata has no reasoning
  levels or default effort, a 10 000-byte truncation policy and generic tool
  settings. The explicitly sent effort is still passed to the provider
  (`build_reasoning`, `core/src/client.rs:883-892`).
- **If the provider refuses the slug on the next turn**, an HTTP 400 becomes
  `InvalidRequest` (`codex-api/src/api_bridge.rs:118-145`), which is not
  retried (`protocol/src/error.rs:389`) and is reported with error class
  `Other` (`protocol/src/error.rs:477`). Other statuses become
  `UnexpectedStatus` and are retried with backoff first. Either way the turn
  ends with an error. With a ChatGPT sign-in an unavailable model is refused
  with HTTP 400 `model_not_found` (`model_not_in_accessible_catalog`), turn
  error class `other`. If that turn belonged to an active Goal, the Goal is set
  **blocked** (`on_turn_error`, `ext/goal/src/extension.rs:442-475`;
  `stop_active_goal_for_turn`, `ext/goal/src/runtime.rs:523`) and needs an
  explicit resume after the model is corrected.

### Reaching gpt-6.2

The runtime's model list is filtered by the client version it advertises for
the model catalogue. Open Interpreter advertises a fixed, validated Codex
compatibility profile, `0.159.0` (`client_version_to_whole_for_product`,
`models-manager/src/lib.rs`; test
`open_interpreter_advertises_validated_codex_compatibility_profile`), and
models whose `minimal_client_version` is newer are not offered. Offering
`gpt-6.2-sol` therefore needs a runtime change (validate the newer profile,
then raise the advertised version), a runtime release, and a Workstation
bundle with that runtime. Until then `gpt-6.1-sol` is the highest model
offered; the bundled catalogue does not list `gpt-6.1-terra`.

## Proof after a change

1. `GET …/model` reports the new values.
2. The thread's rollout has a `thread_settings_applied` event with the new
   `model` and `effort` (`ThreadSettingsApplied`, `protocol/src/protocol.rs`;
   `emit_applied`, `core/src/session/thread_settings.rs`).
3. The **next** turn's `turn_context` item in the rollout carries the new
   model and effort. The turn that was active during the change still shows
   the old ones.

## Caveat: pending restart continuation

A successful standalone settings update clears the session's record of the
last started turn (`core/src/session/thread_settings.rs:51-56`). That record
is used only by the one-shot continuation the runtime attempts right after a
daemon restart restores a thread whose turn was interrupted
(`continue_daemon_turn`, `app-server/src/request_processors/daemon_continuation.rs:118`):
it starts only if the last started turn is still the interrupted one
(`core/src/session/turn_input.rs:449-454`). If an update lands in that window,
the continuation is rejected as superseded and is not retried; the
interrupted turn is already closed as aborted.

In practice:

- Restart recovery runs only for a managed daemon on a Unix socket
  (`managed_daemon`, `app-server/src/lib.rs`). Workstation starts the runtime
  over stdio, which never restores interrupted turns, so the caveat does not
  apply to it.
- For a managed daemon it matters only in the seconds after a restart that
  interrupted a turn. At any other time an update has no effect on
  continuation.
- A thread with an **active Goal** still continues: the Goal's own idle
  continuation uses an ordinary start-if-idle without that check
  (`continue_if_idle`, `ext/goal/src/runtime.rs:657-723`). It runs a fresh
  Goal turn rather than the "Resuming interrupted work" turn.
- A thread without an active Goal stays idle until its next input.

Avoid changing a model during a runtime restart; change it before or after.
