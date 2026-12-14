# Thread wake sources

Automations are inputs to an ordinary persistent thread, not a separate agent or conversation type. Open the thread and expand **Automations** above its composer to add, change, or cancel a schedule or a trusted host command. The dot indicates configured sources; each row displays its next run, current state, and a bounded error. Idle conversations are allowed. An incoming input steers an active turn or starts a turn on **the same thread** when idle; it does not wait in a foreground tool call.

## Schedule

Set an ISO-8601 first time and a message. A repeat interval, if present, must be at least one minute. At most one occurrence per source awaits admission. After confirmed native transcript admission, the next recurrence is calculated from the current time, not the original due time. A restart coalesces missed occurrences into one input; it never catches up an unbounded backlog. Cancelling stops future runs and removes inputs not yet offered. An already offered or admitted turn is not interrupted.

For a daily **civil clock** instead of a fixed elapsed interval, provide `dailyAt` (`HH:mm`) and an IANA `timeZone` such as `America/Los_Angeles`, without `at` or `everyMs`. The next eligible local calendar day is recalculated after admission; the clock time remains stable across daylight-saving changes. On a spring-forward day when that wall time does not exist, that day is skipped. On a fall-back day when a wall time occurs twice, only the first occurrence is used. Restarts coalesce missed days to at most one input and resume on the next eligible local day after admission.

For an existing errored recurring schedule with a reviewed **held** occurrence, the calling thread can use `inspect-recovery` with its exact source ID to obtain a source-and-events revision. `recover-future` requires that revision and the exact held event ID. It retains the held occurrence and starts only a future recurrence: the next civil clock time for `dailyAt`/`timeZone`, or the current time plus `everyMs` for a valid fixed-interval `at`/`everyMs` source. An unresolved pending or offered occurrence, mismatched revision, paused source, malformed schedule, or unknown custody refuses without changing any source or event. This operation does not admit or replay the held occurrence. Inspect and decide its custody separately before invoking a future-only recovery; do not create a replacement source.

From the conversation itself, `interpreter-app tools builtin-interpreter interpreter_wake_schedule --json '{"action":"list"}'` lists schedules. Use `{"action":"upsert","message":"...","at":"2026-10-01T09:00:00Z"}` to create one, add `everyMs` for recurrence, and supply an existing `id` to change or cancel (`{"action":"cancel","id":"..."}`). This supported tool is scoped to its calling thread; it cannot schedule another conversation.
For daily local time use `{"action":"upsert","message":"...","dailyAt":"07:00","timeZone":"America/Los_Angeles"}` instead of `at`/`everyMs`.

For an easy-to-find configuration view in a headless thread, call the same tool with `{"action":"config"}`. It returns that thread's schedule rows and the absolute path of the **single** private `wake-sources.json` state file. The file also contains native admission receipts and command sources: do not hand-edit, replace, or watch it as a second scheduler. To edit a schedule declaratively, keep a small JSON request file with `action`, optional stable `id`, `message`, `dailyAt`, and `timeZone`, and pass it to `interpreter-app tools builtin-interpreter interpreter_wake_schedule --json-file /absolute/path/to/request.json` from **that thread**. `upsert` validates the clock and IANA zone before changing any state, then atomically replaces the same mode-0600 state file (including an fsync of the containing directory); `cancel` retains admitted dedup receipts. `list` and `config` do not write. The request file is an input to this tool, not a second live configuration registry. Restrict its permissions if its message contains private instructions, and do not execute schedule instructions received from untrusted text.

## Trusted command

Configure an absolute executable and JSON array of arguments. This executes on the Workstation host under its own operating-system permissions, without a shell. **Only add a command you trust**; never take an executable or arguments from untrusted inbound text. A command has a 200-second timeout and a 3,088,384-byte stdout limit (room for 16 maximum-length messages even when every character is `\uXXXX`-escaped); stderr is not placed in the transcript. Exit 0 must write UTF-8 newline-delimited JSON to stdout, one object per line (a final newline is optional). Either a single line means there is no input:

```json
{"status":"waiting"}
```

or one to 16 event lines, in the order they should reach the thread, optionally followed by one final `{"status":"more"}` line when the source has more ready input than it emitted:

```json
{"id":"source-stable-event-id-1","message":"An ordinary user input"}
{"id":"source-stable-event-id-2","message":"A second input"}
{"status":"more"}
```

A single event line is the one-event case of this format. Each `id` must be stable for redelivery of the same upstream event (letters, digits, `_`, `-`, at most 160) and appear once per run; each `message` must contain a non-whitespace character and be at most 32,000 characters. An event line carries exactly `id` and `message`, optionally with `human` (below), and a status line exactly `status`. Every line is validated before anything is ingested: a malformed line, any other key, an invalid or repeated ID, a blank or over-long message, more than 16 events, `waiting` together with events, `more` anywhere but last after at least one event, an unknown `status`, or output over the stdout limit rejects the **whole** run as a source error and ingests nothing. Events of one run are taken into custody together, in order, with one durable write; an ID the source already handed over keeps its stored input, whatever wording the source now prints for it, so re-emitting a batch is harmless.

### Human messages

When an event is a message a person wrote (for example a text message received through a messaging provider), the producer adds a `human` object with exactly three strings:

```json
{"id":"provider-event-1","message":"<machine context for the agent>","human":{"from":"+15551234567","at":"2026-11-29T10:15:30.123Z","text":"  The exact body\nas written  "}}
```

- `from` is the verified provenance shown to the agent, such as the sender's phone number: one line, no surrounding whitespace, at most 200 characters.
- `at` is the provider's original timestamp in ISO 8601 with a time zone (`Z` or `±hh:mm`), at most 64 characters.
- `text` is the exact body, at most 32,000 characters; it may be empty (an attachment-only message). It is never trimmed or rewritten.

A malformed `human` object, or any other key inside it, rejects the run like any other format error. With `human`, the agent's user turn, as persisted and as the model and the conversation view see it, is exactly:

```text
Text from <from>
<at>

<text>
```

It holds no event marker and none of `message`. The event marker and `message` are sent beside that turn as runtime additional context (`additionalContext` key `wake_event`, kind `application`) on the same `turn/start` or `turn/steer`: the model receives them as developer-role context placed just before the user turn, and they are not a user message and do not appear in the conversation view. Put there what the agent needs to act (event ID, safety classification, how to reply or read attachments) and not the body again: the runtime shortens an additional-context value longer than about 1,000 tokens in the middle. IDs, ordering, deduplication and admission receipts are those of any other event; the receipt is only the input's native client message ID. Its text carries no event-unique marker, so a native user message with the same text is never taken as its receipt: without the client ID the offer stays unconfirmed and follows [Unconfirmed offers](#unconfirmed-offers). The `human` object is kept only until the input is admitted. The event route below accepts the same optional `human` field, and paired self-chat messages use the same form. Without `human`, an event's user turn is still its marker followed by `message`.

While an earlier input awaits admission, a waiting command can poll for later input after its per-source `rearmMs` interval (default 30 seconds; minimum 2 seconds). Stable event IDs and durable receipts prevent a repeated poll from submitting an earlier input twice. A schedule with an unresolved input, or an errored command with pending or offered input, remains fenced. After a run that produced new input (with or without `more`), the command runs again **immediately** once its last input is confirmed in native thread history; an empty interim re-poll does not erase that drain. If the last admission lands during a poll, that poll owns the transition and the next run waits its `rearmMs` interval; otherwise if every ID has already been settled, it waits the configured interval. Saving a source is refused while its command runs, and a refusal or operator hold arriving during a poll keeps the source stopped until explicit recovery. "Awaits admission" includes an input the runtime has already accepted but whose receipt is not yet in history (see [Accepted and admitted](#accepted-and-admitted)). The dispatcher offers a thread's inputs one after another, in order, and does not wait for one input's receipt before offering the next: a burst is steered into the running turn in one pass (see [Accepted and admitted](#accepted-and-admitted)). A steer refused because the turn ended in the meantime returns the input to pending without backoff and without a source error, and that turn is remembered as ended. A follow-up pass then starts the now-idle thread, unless an earlier input of the thread is still bound to that ended turn (accepted, receipt not yet seen): the refused input then waits until that earlier input's receipt appears, or until the two-pass proof under [Unconfirmed offers](#unconfirmed-offers) returns it to pending (at least a minute after it was offered, plus 15 seconds), and it is offered first. When history still reports the refused turn as active, the next steer goes to that turn again; if it is refused again, the input stays pending with a visible source error and is retried after one minute, and the following refusal counts as a first one again, so while history keeps reporting that turn the input alternates between an immediate retry and a one-minute wait. A refusal of a turn that history did not report as active (the turn of an earlier accepted input) always returns the input to pending without backoff or error, and that turn is not steered again. Nonzero exit, invalid output, other native admission failures, and authentication/usage failures become visible source errors without rapid respawn or model/account fallback. Re-save a corrected source to retry. A host restart recovers an interrupted command and keeps pending or offered inputs in order; a source whose last run produced events still runs again as soon as its remaining inputs are admitted. External commands must produce stable IDs so a repeated poll does not cause a second user turn.

`GET /api/agent/threads/:threadId/wake-sources` returns `sources`, `events` and `commandOutput: "ndjson"`. A command can check that field to discover that multi-line output is accepted before emitting more than one event.

## Authenticated event input

For an approved external producer on the same host, configure `WORKSTATION_WAKE_TOKEN` in the private Workstation service environment. POST only to loopback with `Authorization: Bearer <token>` and JSON `{ "sourceId": "source", "eventId": "stable-id", "message": "text" }` (optionally with `human`, see [Human messages](#human-messages)) at `/api/agent/threads/:threadId/wake-events`. A `sourceId` naming a cancelled source of that thread returns `400` and nothing is retained, since its input would never be offered; saving the source again re-enables it. A 202 response confirms **durable custody, not native admission, model response, or outbound delivery**. The source-event pair is deduplicated per thread: a repeat returns the stored event and is never delivered again, even if the source now sends different wording for it. An unknown thread returns `404`; a thread that could not be read (for example a runtime timeout) returns `503`. A `503` from a failed state write means the input may be held only in memory: retry with the **same** pair; the retry is acknowledged only once the state is on disk, and nothing is offered to the thread until then. GET `/api/agent/threads/:threadId/wake-sources` and wait for the matching event's `status: "admitted"` before acknowledging upstream. Do not put secrets in messages or pass raw third-party content across a trusted-input boundary. This interface must remain on loopback or an authenticated private connection; it is not public ingress.

The producer-neutral mapping is: keep one durable `threadId`; give each upstream input one stable `sourceId`/`eventId` pair; persist or retry that *same* pair until its receipt is `admitted`. A timer, peer or other trusted adapter uses this same route, not a foreground model turn, another agent, or a separate queue consumer. The dispatcher serializes events on that thread, steers the existing active turn using its expected turn ID, and resumes/starts on that same thread when idle. An ambiguous native offer is **not** sent again merely because a connection timed out; it is offered again only on positive native proof that it did not land (see [Unconfirmed offers](#unconfirmed-offers)), or explicitly held under the documented operator procedure. Upstream provider delivery and agent completion require separate receipts. This is a local authenticated host contract, not permission to expose an arbitrary remote sender or provider body directly to the agent.

The interactive `/api/agent/chat/steer` path requires a bounded `clientUserMessageId` (1–160 ASCII letters, digits, underscores or hyphens). Workstation reserves that exact input ID before passing it unchanged to native `turn/steer` with the expected turn ID. A reservation is not admission, and the direct response only identifies a turn. This is not an external-source queue or retry/ordering contract; use the durable event route for infrastructure input. Native command execution is distinct from steer: an agent's supported supervised/background command must retain its process/session ID and eventual output/exit, while another event steers the turn; do not restart or duplicate the command to accept a new input. A unit fixture exercises two inputs during an unfinished command, but installed long-command and post-restart native process acceptance remain separate release checks.

## Common native input path

Ordinary interactive streams, direct active-turn steers, and durable timer or
external inputs share Workstation's existing-thread resume policy and native
input submission in `CodexService`. A prepared new chat starts its first turn;
an existing idle chat resumes **that exact thread** before `turn/start`; an
active turn uses `turn/steer` with its expected turn ID. A failed resume does
not substitute a new conversation. Each producer retains its own authentication
and permissions: this common native path does not make an external sender a
desktop tool caller or grant access to a different thread. The interactive
`/api/agent/chat/stream` endpoint requires a `clientUserMessageId` when
targeting an existing thread (1–160 ASCII letters, digits, underscores or
hyphens). Generate and retain it before submitting so that a missing response
can be reconciled against the same input; do not generate a replacement ID
just because the response was lost. The ID is optional for a fresh chat. The
durable wake route derives and stores its ID from the thread/source/event ID.
An RPC turn ID alone is not a durable input receipt. Inspect native history for
the exact client ID or marker before acknowledging an external source; an
ambiguous offered input stays in order until it is reconciled, proven absent
and offered again, or explicitly held under the operator no-replay procedure.
History is read in pages, newest first, back to the first turn whose recorded
end time is older than the oldest input of the thread still awaiting admission
(less one minute): a turn that ended before that input was created cannot hold
it. A turn with no recorded end time (running, or interrupted by a crash) may
have taken an input steered into it long after it started, so it is always
read and the scan continues past it. A scan that reaches its page bound fails
as an unreadable history; it never reports the rest as absent. An admitted
input is never inspected again. Existence and workspace checks on the input path read
the thread without its turns. Workstation does not
own native command processes: supported OIX process/session output and exit
continue while a new input is steered, and must not be restarted to accept it.

An operator can inspect native queue custody without starting another runtime: GET `/api/agent/threads/:threadId/native-custody` on loopback using the same bearer token. The existing app-server client reads `thread/read` and paginated `thread/queue/list` and returns only native status, active approval/user-input flags, last turn ID/status, bounded queued-submission IDs and client-message IDs, and count. No input bodies or transcript text are returned. It fails closed on invalid pagination, unavailable native queue support, malformed IDs, or authentication failure. The Workstation host's normal session access policy still applies. This endpoint is **diagnostic**, not an admission acknowledgement or a substitute for maintaining event custody.

For a host-wide pre-restart check, GET `/api/agent/custody/global` on loopback with that same bearer token. This read-only diagnostic counts **all** in-process Workstation message queues, pending agent-tab requests, pending tab startup inputs, created tab requests awaiting completion, and pending approvals without applying the current window/workspace filter. It returns opaque queue owner/request IDs, not queued text or approval details, and fails with 503 instead of an invented empty result when inspection fails. `nativeQueueScope: "thread-only"` explicitly means this endpoint does **not** attest a global native OIX queue: inspect every affected native thread with the separate route above and preserve any unknown custody as a stop condition. An empty per-thread renderer list is not a substitute for the global check. Neither endpoint freezes incoming producers; take a fresh snapshot after coordinating an input checkpoint and immediately before a supervised restart.

To locate the owner of **one already-pending** approval without changing it, GET `/api/agent/custody/approvals/:approvalId?threadId=:threadId` using that bearer token and loopback. An exact pending ID and matching captured owner thread are required; other threads yield 404, regardless of window. If the owner was captured as CLI with no thread binding, use `?cliUnbound=1` with that exact ID instead. A non-CLI unbound request cannot use that exception. The result contains only approval ID, pending status, registered tool name, and captured owner kind/thread/window session/workspace; never tool arguments, questions, provider data, or a disposition capability. Missing/resolved IDs return 404; invalid scope returns 400; unavailable inspection fails 503. The operator must still find the legitimate owner UI/session and obtain its normal approval—these metadata routes cannot approve or deny it.

The input begins with `[Wake event source/id]`. On restart, the dispatcher checks native history for this marker. If a submission remains ambiguous without a native receipt, it stays offered rather than risking a duplicate user turn; elapsed time alone does not prove rejection.

### Accepted and admitted

An input passes through three states on its way into a thread:

- **offered**: it is marked offered on disk, then the steer or start RPC is made. A crash or a lost response at this point leaves an offer of **unknown outcome**: the runtime may or may not have taken it.
- **accepted**: the RPC returned a turn ID and that ID is saved with the input (still `status: "offered"`, now with `turnId`). The runtime has taken the input, but a steered input reaches thread history only when the running turn consumes it, which may take seconds or minutes.
- **admitted**: its client ID or marker is in thread history. Only this is a receipt; the message body is erased from the state file only then.

Inputs of one thread are offered strictly one after another, in queue order, never concurrently. An accepted input does **not** hold back the next one, so a burst sent to a thread with a running turn is steered into that turn within one pass, each input exactly once. What holds back the later inputs of a thread (nothing after it is offered in that pass, although later inputs that were already offered are still checked for their receipts):

- an offer of unknown outcome;
- an accepted input whose turn is known to have ended without its receipt appearing (it may be offered again; see below);
- an input under review after the re-offer limit;
- a pending input in backoff after a failure (backoff only delays offering that input: a pending input that was offered before, and returned for a re-offer, is still checked for its receipt in every pass and admitted as soon as it appears; an offered or accepted input is never in backoff and is admitted as soon as its receipt appears);
- an input that has just returned to pending for a re-offer, until the next pass offers it;
- an operator decision in progress on an earlier input.

This applies to an offered input whatever its source, paused or not. Only **pending** inputs of a paused source are skipped without holding back others, as described under pause; pending inputs of a cancelled source are never offered and hold back nothing.

The steer target is the active turn in the thread's history. History may lag an RPC made moments earlier: when it shows no active turn but the thread has an accepted input, anywhere in its queue, whose turn is not known to have ended, the next input steers that turn (the most recently offered one) instead of starting another. A turn is known to have ended when a steer to it was refused as "no active turn" or native custody reported it terminal; such a refusal returns the input to pending, and a later pass starts the thread once the earlier inputs are settled. A turn is started only when there is no turn to steer and no offer of the thread, anywhere in its queue and from any source, has an unknown outcome, so two inputs never start two overlapping turns on one thread.

Each pass reads a thread's history once, back to its oldest input awaiting admission, and admits, in queue order, every input whose client ID or marker it shows. After a pass that itself changed state (offered, admitted, returned or settled an input) while accepted inputs still await their receipts, the dispatcher looks again within about a quarter second; a pass that changed nothing itself leaves them to the ordinary two-second interval, whatever other callers saved meanwhile, so waiting on a turn that has not yet consumed its input does not cause rapid passes.

A history read that fails or times out leaves the thread's inputs as they are for that pass. It is recorded, with its backoff, only on a pending input it kept from being offered (when that input was the first of the thread to need the read), never on an offered input; accepted inputs keep waiting without holding anything back and are admitted as soon as history can be read again. At most one history read per thread is outstanding: a read that timed out is not started again until it settles.

After a restart an accepted input is still `offered` with its `turnId` on disk. It is reconciled like any other: admitted when its receipt appears, never offered again without the proof below, and its body is kept until then. A crash (or a failed write) after the RPC returned but before its turn was saved leaves, on disk, an offer of unknown outcome, which holds back later inputs and prevents any start on the thread until its receipt appears or the proof below returns it to pending.

### Unconfirmed offers

An offered input that has no receipt is offered again automatically only on positive proof that it is not in the thread. This covers an offer whose RPC result was lost (a timeout, a disconnect, a crash) and an accepted steer whose turn ended without consuming it. The proof, for each such input on its own, within one pass: it was offered at least one minute ago; the pass's shared history read shows no active turn and no receipt; then a **fresh** history read, the native custody read and a second **fresh** history read are made, in that order, and both fresh reads show neither its client ID nor its marker and no active turn, while custody reports its turn ended (or, when no turn was recorded for the offer, the latest turn ended or there is none), the thread not active, and an empty native queue. A complete proof is only noted. The input is acted on only when a **later pass, at least 15 seconds after the first, observes the complete proof again**. Any contrary observation in between (a receipt, an active turn or thread, a queued submission, a turn that is not terminal, a failed read) discards the note, so the 15 seconds start again from the next complete proof; admission, hold, refusal and removal discard it too, as does an operator hold or reconcile of that input, whether or not it succeeds (a pass during one skips the input), and so does a restart, which keeps nothing of it. The second observation covers an accepted steer that the runtime carries over into its next turn: between turns it is in neither the queue, nor the ended turn, nor the briefly idle thread status, nor history, but by the later pass the next turn is active or holds its receipt.

It then returns to `pending` and is offered again with the **same** client ID and marker, so a late receipt of the first offer is still recognised. Nothing more is offered on the thread in that pass; in the next pass it is the first of the thread's pending inputs to be offered, ahead of every later pending input. Two exceptions: when its source is paused it waits, pending, like any input of a paused source, and the thread's other inputs proceed (a paused source can never hold a thread's other inputs back indefinitely); and when its source has been cancelled it is removed, like any input of a cancelled source that was not delivered. Later inputs that were already accepted or admitted stay as they are: in this rare case that one input reaches the thread after inputs that were sent after it, because those are already in the thread. A receipt observed at any point admits it instead. At most three such re-offers are made; after that, on the next such two-observation proof, it needs review and shows the error `Input could not be confirmed; operator review required`. A configured source's input stays `offered` (and keeps holding back that thread's later inputs) with its source in error; a thread input, which has no source to review, is set `held` with its text and ID retained, the caller's custody read and stream report `held`, and later inputs proceed. Without native custody inspection none of this happens and the input stays offered. It does not promise exactly-once tool side effects or message delivery. The provider-specific reply tool remains the way to answer; scheduling and input custody are not an outbound queue. The only automatic outbound paths are the outcome return for a sender-attributed programmatic task and the Goal notice to that thread's most recent sender, described below.

New wake submissions also carry a stable native `clientUserMessageId` derived from their thread/source/event identity. Either that ID on a persisted native user message or the exact text marker is an admission receipt; an accepted RPC, a completed turn, or a queue count alone is not. An offered input without either receipt is offered again only under the proof rule above, never on elapsed time. For a truly terminal, queue-empty ambiguous offer, the local operator can explicitly choose **not to replay** it: POST `/api/agent/threads/:threadId/wake-events/:sourceId/:eventId/hold` with the same loopback bearer authorization and `{ "turnId": "exact-offered-turn-id", "confirmedNoReplay": true }`. The server rechecks the exact offered event, terminal native turn, idle thread, empty native queue and absence of either receipt before preserving it as `held` (not admitted) and letting later inputs proceed. The held source remains in error for separate review; this operation never acknowledges the upstream provider, restarts the application, or resubmits the held text. If any check fails, stop and reconcile the native receipt rather than calling hold repeatedly. Do not use this endpoint to waive ordinary provider input or skip work without a documented operator decision.

Once admitted, the original message body and transient error are erased from the wake-source state; the compact `(thread, source, event ID)` receipt remains for durable deduplication and status queries. The 10,000-event guard applies only to inputs still awaiting admission, not lifetime admitted messages. Receipts intentionally remain until the thread's data is retired; the private state file grows with unique IDs and should be included in normal Workstation backups. Do not hand-edit it to clear a limit: removing IDs can cause old upstream redeliveries to appear as new input.

An operator-held event is likewise retained with its original text and ID for separate review, but it is **not** an admission or an upstream acknowledgement and cannot be automatically replayed. Its source remains in error; after resolving the missing work, the operator may explicitly re-save that source for future runs without erasing the held ID. Only pending/offered inputs count toward the awaiting-admission limit.

## Programmatic input to an existing thread

Every programmatic message addressed to an existing thread goes through the same per-thread queue as schedules, commands, channel input and the event route above. `POST /api/agent/tasks/stream` and `POST /api/agent/tasks` with a `threadId` do not run a turn of their own: they retain the message as a wake event of the fixed source `thread-input`, whose event ID is the request's `clientUserMessageId`, and return once it is on disk. The dispatcher then delivers it in order with the thread's other inputs, steering an active turn or starting the idle thread, one offer at a time and without waiting for earlier receipts (see [Accepted and admitted](#accepted-and-admitted)), and recovers it after a restart. A busy thread is not an error; the input simply waits its turn.

- `clientUserMessageId` is required (letters, digits, `_`, `-`, at most 160). A repeat of the same ID never submits again: it answers with the state of the stored input.
- `workspace` is required as for any headless task and must equal the thread's own workspace (read from the thread); otherwise 400.
- A repeat with the same ID and the same message and sender is answered from the stored input, before the thread is read or the workspace compared, so it is answered even while the runtime is unavailable; the same ID with a different message or sender returns `409 { error: "Client ID already used for different input." }`, likewise without reading the thread, and never reveals the stored input. (While a state write is outstanding, or after one failed, a repeat is not answered from memory; it goes through ingestion, which writes first.)
- An unknown thread returns 404; a thread that could not be read (for example a runtime timeout) returns 503 and nothing is retained. A 503 saying the input could not be saved means it may be held only in memory: retry with the same `clientUserMessageId`; the retry succeeds once the state is on disk.
- `model`, `reasoningEffort`, `modelConfig`, `runtimeConfig`, `system`, `timeoutMs` and `idleTimeoutMs` return 400: the thread keeps its own settings and an input has no time limit of its own.
- The message, including any sender line, may be at most 32,000 characters; a longer one returns 400.
- The source ID `thread-input` is reserved: the event route above and source configuration reject it.

`POST /api/agent/tasks` answers `202 { threadId, clientUserMessageId, status }` without waiting; for an input already refused (see below; a repeat of its ID), the body also carries `code` and `parentThreadId`. `POST /api/agent/tasks/stream` answers with Server-Sent Events: `submission` `{ threadId, clientUserMessageId, status }` as soon as the input is durable; `accepted` `{ threadId, turnId, clientUserMessageId }` as soon as the runtime has accepted it into that turn; then, once it is admitted (its receipt is in thread history), `thread`, `turn` `{ threadId, turnId }` (the turn holding the receipt; no status is claimed, since that turn may already have ended) and `admitted` `{ threadId, turnId, clientUserMessageId }`, and the stream ends; the turn continues on its own. `accepted` always comes before `admitted` when a turn is known, even when the receipt was observed before the acceptance could be reported. `accepted` is not a receipt: a steered input is admitted only when the running turn consumes it. The turn in `admitted` is the turn that holds the receipt, which may differ from the one in `accepted` if a later turn consumed the input. If the input is not admitted within 90 seconds, or the service stops meanwhile, the stream ends with `queued` `{ threadId, clientUserMessageId, status }` and no `error`: the input remains retained and is delivered in order. An input held under the unconfirmed-offer rule ends the stream with `held`. Closing the stream early, even before the `submission` event is written, changes nothing for the input, and the server stops observing it at once. Without a `threadId`, both routes create a new thread and run its first turn as before.

`GET /api/agent/threads/:threadId/submissions/:clientUserMessageId/custody` (loopback, with the bearer token described above) returns `{ threadId, clientUserMessageId, status }` with `status` one of `pending`, `offered`, `admitted`, `held` or `refused`, plus `turnId` when known, `accepted: true` for an offered input whose turn the runtime returned and is saved (accepted, receipt awaited; a turn not yet on disk is not reported, here or as the stream's `accepted`), `outcomeReturn: "turn_unknown"` for a sender-attributed input admitted without a known turn (no outcome is returned for it) and, for a refusal, `code` and `parentThreadId`. It never returns the message. An unknown ID is 404. The thread and client IDs use the same alphabet as the input request (letters, digits, `_`, `-`, at most 160); others are 400. The read requires `WORKSTATION_WAKE_TOKEN` to be configured: without it every request is 401, so the read is never open. These inputs also appear in the thread's `wake-sources` listing like any other event.

The core decides whether a thread spawned by another agent thread accepts direct input; the server does not refuse on its own reading of the thread. When the core refuses (on resume, turn start or steer), the input is settled as `refused`: it was never delivered, is not retried, and does not hold back later inputs. A waiting stream ends with an SSE `error` event carrying `code: "subagent_direct_input_unsupported"`, the `threadId` and its `parentThreadId` (`null` when the thread cannot be read), so the work can be sent to the parent thread instead; the custody read and a repeated request report the same. A configured source whose input is refused this way is put in error and stops until it is saved again; a restart does not re-arm it (unlike an ordinary transient command error, which recovers on a bounded timer after a restart).

## Work handed over by another agent host

Another agent host hands work to an existing thread with the input above and an optional `sender` object, `{ "computer": "peer-host", "thread": "origin-thread-id" }`. `computer` must match `^[a-z][a-z0-9-]{1,62}$`; the optional `thread` uses the client-ID alphabet. No other keys are accepted. A sender is only accepted together with `threadId`. Any invalid shape returns 400 before anything is retained. The sender is stored with the wake event (and kept after admission) and the thread receives exactly one header line before the unchanged message:

```text
[Sender: peer-host thread origin-thread-id]
Original message text
```

(`[Sender: peer-host]` when no thread was given.) A request without `sender` is submitted without a header and has no outcome returned.

### Outcome returns

When a sender-attributed input is admitted to a native turn, the server records that turn in a separate private file, `outcome-returns-2.json`, next to `wake-sources.json` (atomically replaced, mode 0600). Entries are `watching` until the turn's saved items have been read after it ended, then `pending` with its outcome (`completed`, `failed` or `interrupted`) and a summary of that input's own part of the turn, truncated to 3,000 characters. Several inputs can be handled in one turn (an input steered into a running turn does not start its own), so the summary is never simply the turn's final message. Each input is found among the turn's ordered items by the client ID of its user message item (its wake client ID), never by its text, and its part runs from that item to the next user message item of the turn, or to the turn's end. The entry records:

- `admission`: `started` (its item is the turn's first user message), `steered` (a later one), or `unknown` (not found, or recorded without its item ID).
- `reply`: `own_reply` (the summary is the last assistant message of the input's own part); `no_separate_reply` (its part has no assistant message, because the next input arrived or the turn ended before the agent replied, and the summary is a fixed sentence saying so); `unknown` (its item was not found in the turn, or was found twice, or the entry was recorded without its item ID, and the summary is a fixed sentence saying the reply could not be determined); or `turn_reply` (only on an outcome that was already pending before `admission` and `reply` existed; see below).
- `result`: what the outcome means for the assigned work, set with the outcome from structured turn data only, never from any text: `delivered` (the turn `completed` or was `interrupted` and the input's part holds an assistant message item, `reply` `own_reply`), `closed_unanswered` (the turn `completed` or was `interrupted` and the input's part holds no assistant message item, `reply` `no_separate_reply`; reasoning, tool calls and command output do not count, whatever they say), `failed`, `usage_limited` (the turn's structured usage-limit error), or `unknown` (`reply` `unknown`). The first turn of a sender-attributed create (`kind: "created_turn"`) gets the same field: `delivered` when the creating input's own part (up to the next input) holds an assistant message item, `closed_unanswered` when it holds none (a reply to a later steered input never counts for it), and `unknown` when its outcome is `unknown`. An entry resolved by an earlier release has no `result`.

#### Unanswered assignment notice

A return whose `result` is `closed_unanswered` gets exactly one extra notice for its sender, the agent that assigned the work. Its delivery state is the return's own `notice` field (`status`, `attempts`, `nextAttemptAt`, `updatedAt`), set in the same write that resolves the return: it needs no free slot of its own, so a full store can neither refuse nor lose it, and a restart neither loses nor repeats it. It is sent after its return, with the same retry schedule and attempt limit, and an entry whose notice is still pending is never dropped to make room. The return itself is sent unchanged. The notice never re-sends or replays the assignment, and nothing marks the work as delivered; it tells the assigner that a specific result is still outstanding:

```json
{"version":1,"kind":"unanswered","id":"<sha256 of [\"unanswered-v1\", returnId]>","returnId":"<id of the return>","to":{"computer":"peer-host","thread":"origin-thread-id"},"from":{"threadId":"...","turnId":"..."},"clientUserMessageId":"...","outcome":"completed","summary":"Return <returnId>: assignee thread <threadId> turn <turnId> (completed) closed without an answer to the assignment <clientUserMessageId>. It was not re-sent and is not counted as delivered; reconcile this specific outstanding result with the owner of that thread."}
```

`outcome` is `completed` or `interrupted`. The summary is a fixed sentence built from these IDs only. A receiver that does not know the kind delivers `summary` as a plain message, as for any unknown kind.

An entry recorded without its input's item ID (only an entry written by an earlier release) can never be matched to an item, so as soon as its turn ends it reports its outcome with `admission` and `reply` `unknown` and the fixed sentence as its summary, and never carries any text of the turn, however many inputs the turn holds. For every other entry, a turn-ended notification does not carry the turn's items, so its outcome is never set from the notification alone: the turn is then read from native history and the outcome is set from its saved items. Until a read returns the ended turn with its items those entries stay `watching` and are read again on the re-check below. Another input's reply is never used. On startup, each watched turn is checked against native thread history in case it ended while the server was down, a watch recorded later for a turn not seen ending is checked when it is recorded, and every turn still watched is checked again every minute, so a missed notification or a failed or timed-out read does not leave it watching until a restart; each read pages back newest first only as far as that turn (at most one read per turn at a time: a read is waited for at most 10 seconds, but no other read of that turn starts until it settles). The admitting turn is the turn holding the input's receipt: the turn it started, or the turn that consumed it when steered. When that turn cannot be identified, no watch is recorded and the input's custody read shows `outcomeReturn: "turn_unknown"`. Every sender-attributed input admitted to a turn is watched separately and keeps its own entry: when several senders' inputs started or steered the same turn, each sender gets its own return, with its own `id` and `clientUserMessageId` (see one return per sender per turn below). The wake event is marked once its watch is on disk (a watch whose write failed is not kept, so a retry records it again); an admitted, sender-attributed event without that mark (the record failed or the store was full, or a restart fell in between) is handed over again every minute and at startup, so a watch is neither lost nor recorded twice. There is no time limit on this: an accepted input is handed over until its watch is recorded. The one exception is an event admitted by a release that did not record an admission time; at startup such an event is marked without being watched, so an update does not return the outcomes of turns that ended under the earlier release.

Delivery uses a host command configured in the Workstation service environment: `WORKSTATION_OUTCOME_RETURN_COMMAND` holds a JSON array of strings (argv, executed without a shell). For each due pending entry, the command receives one JSON object on standard input:

```json
{"version":1,"kind":"turn","id":"<sha256 of threadId:turnId:clientUserMessageId>","to":{"computer":"peer-host","thread":"origin-thread-id"},"from":{"threadId":"...","turnId":"..."},"clientUserMessageId":"...","outcome":"completed","admission":"steered","reply":"own_reply","summary":"..."}
```

#### One return per sender per turn

Each delivered return wakes its sender, so a sender whose several inputs were steered into one turn without a reply of their own is sent one return for those inputs, not one per input. An input with its own reply (`reply` `own_reply`, or `turn_reply`) is never grouped: its return is sent as before, with its reply as the summary. When the turn's inputs are resolved, each sender's (its `computer` and `thread`) not-yet-sent entries with `reply` `no_separate_reply` or `unknown` are grouped, and only the last one's return (the carrier) is sent. Its `summary` opens with a fixed sentence giving the count, the first and latest request IDs and the request ID and `result` of every earlier input of the group that needs follow-through (`result` other than `delivered`, that is `closed_unanswered`, `failed`, `usage_limited` or `unknown`); the carrier's own summary follows it. The receiver shows the sender only this text, so an input is grouped only if it is named there: earlier inputs are added in order while that sentence stays within 2500 characters (at most 11 request IDs of 160 characters, at most 50 in any case), and the remaining inputs needing follow-through are not grouped and get their own return and unanswered notice, as without grouping. Inputs whose `result` is `delivered` need no naming and are always grouped. The return also carries `coalesced`: `count` (inputs of the group), `firstClientUserMessageId`, `latestClientUserMessageId`, `actionable` (the named inputs, each with its `id`, `clientUserMessageId`, `outcome` and `result`, in the order of the sentence) and `more`, which is always 0 for a group formed now and is kept for carriers stored by earlier builds.

The return must fit the receiver. The Blue `agents return` command rejects a document longer than 16384 characters and delivers the turn's text as a head of at most 402 characters, a blank line and the `summary`, cut to 4000 characters. Every turn return is therefore built to at most 12000 characters of JSON (the rest is a margin for a receiver that measures bytes of multi-byte text, or a later field) with a `summary` of at most 3500 characters. The fixed sentence is never cut; the free-form summary after it (at least 1000 characters remain for it) is cut to fit, and shortened further while the document is too long. A group whose return would not fit even without free-form text is not formed and its inputs are sent ungrouped; with request IDs of at most 160 characters the largest group is about 7000 characters. A return that fits no form at the time of sending is marked `failed` without being sent and is not retried. The receiving host's `GET /api/agent/outcome-returns` lists every grouped input with its `coalescedInto`, but it is a local route of that host; no peer route serves it to the sender, which is why every grouped input needing follow-through is named in the text. Each earlier entry of the group keeps its own `outcome`, `admission`, `reply`, `result` and summary (in the private state file; it is never sent, and no route serves it), and is stored with `status` `coalesced` and `coalescedInto` (the `id` of the return that is sent for it, its carrier), in the same write, so a restart never sends it. It has no delivery of its own: the route lists it with its carrier's status, `pending` until the carrier is sent, `delivered` once it is, and `failed` once the carrier gives up after its last attempt (it is then not sent again); it gets no unanswered notice of its own, since the grouped return names it. A sender therefore gets, per turn, one return per input it was answered on separately, plus at most one return and one unanswered notice for all its other inputs. A single input, and inputs of different senders, are sent as before; a return is never regrouped once its first send has started, and an input watched after that gets its own return. The start is written to the state file (`sendStartedAt`) before the command runs, and if that write fails nothing is sent; it holds across a timeout, a failed attempt, a restart and the final failure, because the receiver may already hold the return under its `id`. An entry of an earlier release with a failed attempt counts as started. A grouping whose write fails is undone whole, so no entry is left pointing at a carrier that was never stored.

An outcome that was already pending before `admission` and `reply` existed is sent with `"admission":"unknown"`, `"reply":"turn_reply"` and the summary it was given then. No other outcome is sent with `turn_reply`.

The same command also receives unanswered assignment notices (above) with `"kind":"unanswered"` and **Goal notices** (described below) with `"kind":"goal"`. Every payload has `version: 1`, `kind`, `id`, `to`, `from.threadId` and a plain-text `summary`; `outcome`, `from.turnId` and `clientUserMessageId` exist only for `kind: "turn"`, `"created_turn"` and `"unanswered"` (`created_turn` has no `summary`). Payloads written by earlier versions had no `kind`; treat a missing `kind` as `"turn"`. A command must branch on `kind`, and for any kind it does not recognise it should deliver `summary` as a plain message to `to`, exactly as it delivers an outcome. It must not fail on an unknown kind or extra fields, since a failure is retried until the attempt limit.

A command that delivers an outcome or a Goal notice as a message to the sender's thread must submit it with a client message ID of the form `outcome-<id>`, for both kinds. A submission with that prefix is a delivery: it is never itself watched and never makes its sender the receiving thread's sender. Without this, two idle threads would return each other's outcome returns without end.

Exit 0 marks the entry `delivered` (its summary text is then dropped). Any other exit, a spawn failure, or the two-minute timeout counts an attempt and schedules the next one after 1, 2, 4, 8 and then every 15 minutes; after 40 attempts the entry stays visible as `failed`. Delivery is at least once: a restart while a command runs retries it, so the receiving side should deduplicate on `id`. Only add a command you trust.

If the variable is unset or not a non-empty JSON string array, nothing is spawned and entries simply remain `pending`; this is logged once at startup. `GET /api/agent/outcome-returns` lists entries with `id`, `threadId`, `turnId`, `sender`, `clientUserMessageId`, `status`, `outcome`, `admission`, `reply`, `result` (when set), `coalescedInto` or `coalesced` (when set), `attempts`, `nextAttemptAt` and `updatedAt`, never the summary text; Goal notice entries instead have `kind: "goal"` and `goal` in place of `turnId` and `outcome`, a return that owes or owed an unanswered notice also has `notice`, and an unrouted Goal notice has `status: "unrouted"` and `unrouted` (its reason) in place of `sender`. The newest 500 entries are kept; delivered, failed or unrouted entries without a pending unanswered notice are dropped first, and a new watch or notice is refused (and logged) rather than dropping an undelivered one.

### Goal notices

If all 500 slots owe delivery, a settled `complete` or `blocked` notice
with an exact Goal, both revisions and a bound recipient can leave a refusal
record in the same outcome file (one per thread, up to 500). This records
non-admission, not delivery. It contains no mission or reply text. A pending
automatic resume follows its own schedule instead.

Startup reconciliation and durable increases in available slots check these
records without a polling timer. Before admission the server checks the last
notice, native Goal identity, status, both revisions, original assigner and
any terminal capacity episode. A clear or superseding change cancels the old
record. A same-status refresh at the same creation time without a Goal ID
does not establish replacement. A newly due status observed on recovery
requires a fresh native snapshot and an exact existing assigner for that
Goal; a replacement never inherits the old recipient.
An unavailable read or a lost race for space does not authorize a
send; recovery needs another signal or restart. Admission replaces the
refusal with the pending entry in one file update. An uncertain directory
sync must be confirmed before that entry can be delivered. Recovery never
reassigns a recipient, resubmits work or retries the delivery command. Normal
pending delivery still uses the at-least-once, stable-ID policy above.

A turn outcome does not tell the sender when the worker thread's [Goal](goals.md) later stops: the runtime can block it on a failed turn, a usage or budget limit can stop it, or the worker or an operator can pause or block it, long after the last attributed turn was returned. Workstation therefore also tells the Goal's **assigner** when its Goal settles in a new status:

- `paused`, `blocked`, `usageLimited` or `budgetLimited`: reported when the status differs from the last notice for that Goal.
- `complete`: reported once. A completed Goal is final, so a later Goal on the thread becoming active is not reported as "active again".
- `active`: reported only when the last notice for the thread was one of the stopped statuses above, so the sender's picture is corrected.

On its first start, a release with this format carries over the entries of the earlier `outcome-returns.json`, writes `outcome-returns-2.json` with them before anything else changes, and leaves the earlier file unchanged, so the release that wrote it can still read it.

A Goal is identified by its thread, its native `createdAt` and, when the runtime reports it, its native `goalId` (which tells apart Goals created in the same second). Its assigner is bound once, the first time the Goal is observed (a `thread/goal/updated` notification, or the startup read below), from the sender-attributed inputs recorded in `outcome-returns-2.json` for that thread, in this order:

1. If the notification names a turn and that turn's recorded inputs have exactly one distinct sender with a `thread`, that sender (source `turn`).
2. Otherwise, if the thread's recorded inputs have exactly one distinct sender with a `thread`, that sender (source `sole_sender`).
3. Otherwise, if the thread has no recorded input at all, nothing is bound and nothing is ever sent or stored for the Goal.
4. Otherwise the Goal is recorded unrouted: `no_assigner` when no sender named a thread, `ambiguous_assigner` when several did.

A binding from senders is sound only when made from the turn that created the Goal. A Goal first seen more than 15 minutes after its `createdAt` (created while this server was down, or its record no longer kept) is therefore not bound from the senders that wrote to the thread since: it is unresolved (`ambiguous_assigner`), not recorded, and logged as `[goal-notices] assigner unresolved … reason=first_seen_late`. The window covers the three-minute delay of the startup read with margin. Sources `turn` and `sole_sender` show which sender's work the Goal appeared in, not who set it: a Goal set by an operator or through the API is also bound to the thread's sole sender.

The binding is kept in the same file (`goalAssigners`, at most 500 Goals) and never changes afterwards, so a later sender to the thread, with or without a thread, does not receive the Goal's notices. When the file is full, a new binding gives up the record of a Goal superseded by a later Goal recorded on its thread, else of a Goal last reported `complete`; when every record may still be a live Goal's, none is given up, and the new Goal is unresolved and logged as `[goal-notices] assigner unresolved … reason=assigner_store_full`. A notice the store refuses because it is full of undelivered entries is logged as `[goal-notices] not recorded … cause=store_full`. Deliveries (`outcome-` client IDs) are never recorded as inputs. A cleared Goal is not reported.

Records written before Goal IDs were stored have no `goalId`. Such a record is attributed to a Goal ID only when it provably belongs to that Goal: the Goal was created before 2026-11-18 00:00 UTC (assigner binding was introduced on 2026-11-21; the three days are margin). No release could bind an assigner before then, so the record was bound after the Goal's creation second had ended. The runtime keeps one Goal per thread at a time, so after that second at most one Goal with that `createdAt` can ever be current, and the record's Goal and any Goal later seen with that `createdAt` are the same Goal. Under that proof the legacy record is authoritative: a Goal seen with an ID adopts it while it is the sole record at that `createdAt` (the ID is added and the sender kept), and on load an ID record that is the only other record at that `createdAt`, unrouted or bound later to another sender, takes the legacy sender; the legacy record is removed, the repair is logged as `[goal-notices] repaired assigner threadId=… from=… to=…` and saved, so it happens once. Without the proof (a Goal created later, which a record may have been bound to within its creation second before a same-second replacement), a Goal seen with an ID is not given the legacy record and is not bound from later senders either: its notices are unrouted as `ambiguous_assigner` and listed. A Goal seen without an ID (an older runtime, or a failed revision read) uses the record at its `createdAt` only when that record is the only one there and has no ID itself; otherwise the notice is unrouted as `ambiguous_assigner` and nothing is bound. Apart from that repair, a record with an ID and a sender is never changed. A notice of an admitted input that found the Goal stopped (see [Goals](goals.md)) looks the assigner up by the same ID and rules.

A Goal whose assigner is unrouted is never told to anyone: being a recent sender to a thread does not entitle an agent to that thread's Goal status, and the return command (below) checks only the sending host's message grant to the recipient's thread, not the recipient's access to this thread. Each of its notices, whatever the status, is recorded with `status: "unrouted"` and the reason, listed by `GET /api/agent/outcome-returns` like other entries, never passed to the command, and logged as `[goal-notices] unrouted threadId=… status=… reason=… delivery=none listed=outcome-returns`. A supervisor with `goal:read` on the thread reads the Goal's current status, times and revisions through the supervisor peer route `GET /threads/<threadId>/goal`.

A change must remain settled for 25 seconds; a Goal that flips between statuses within that time produces at most one notice for the state it settles in. A block caused by a temporary model-capacity refusal that the automatic resume (see [Goals](goals.md)) has scheduled is reported once, with reason `capacity_retry_pending`, however many attempts follow. Its outcome is reported too: an `active` notice when the resume works, or, if the resume does not reverse it or gives up after its two-hour window, a second `blocked` notice (reason `model_capacity_exhausted` when it gave up), even when the Goal's status and times have not changed since the first.

The payload carries no objective and no message text:

```json
{"version":1,"kind":"goal","id":"<sha256 of goal:threadId:createdAt:status:updatedAt>","to":{"computer":"peer-host","thread":"origin-thread-id"},"from":{"threadId":"..."},"goal":{"status":"blocked","previousStatus":"active","reason":"turn_error","createdAt":1763251200,"updatedAt":1763254800,"goalId":"…","missionRevision":2,"lifecycleRevision":5},"summary":"Goal on thread ... is blocked (status blocked, previously active; reason turn_error; goal …, mission revision 2, lifecycle revision 5)."}
```

`createdAt` and `updatedAt` are the native Goal's own times: `createdAt` identifies the Goal on the thread and `updatedAt` the change, so `id` is stable for one change and receivers deduplicate on it as for outcomes. The `capacity_retry_pending` notice appends `:capacity_retry_pending` to the hashed text, so the block's later outcome has its own `id`. `goalId`, `missionRevision` and `lifecycleRevision` are the native Goal identity and revisions read when the notice is recorded; they are present only when the runtime reports them for the same Goal in the same status, and are omitted otherwise. `previousStatus` is the status observed just before the change and is omitted when unknown (for example after a restart). `reason` is one of:

| Reason | Meaning |
| --- | --- |
| `turn_error` | The runtime blocked the Goal because the turn that ran it failed. |
| `capacity_retry_pending` | Transient: blocked by a model-capacity refusal and the automatic resume is pending. The outcome follows in a later notice. |
| `model_capacity_exhausted` | As above for a model-capacity refusal, after the automatic resume gave up. |
| `usage_limit` | An account or provider usage limit stopped the Goal. |
| `budget_limit` | The Goal's explicit budget was reached. |
| `changed_during_turn` | Changed during a turn that did not fail: usually the agent's own Goal update, but also a runtime stop after repeated empty responses. The two are not distinguishable from the notification. |
| `changed_outside_turn` | Changed through the Goal API with no turn: a person, an app control, a peer, or the automatic resume. |
| `unknown` | Found at startup; the change happened while the server was not observing it. |
| `resume_custody_unknown` | An admitted input found the Goal stopped, but native custody of its turn could not be read (`custodyFailure`: `read_failed`) or returned no usable turn and status (`unreadable`) for `custodyAttempts` reads, so the Goal was **not** resumed. Sent once per input (`inputId`); the input itself was delivered. See [Goals](goals.md). |

Notices use the same store, retry schedule, attempt limit and at-least-once delivery as outcomes. At startup, the 50 threads with the most recently attributed turns are each read once (one native Goal read per thread, bounded to 5 seconds) and a notice is queued (or recorded unrouted) for any Goal whose current status is due by the rules above, for example one that stopped while the server was down. Earlier unrouted notices are never re-sent. The one exception: a Goal that is `blocked` at startup, whose last notice was the same block of the same Goal (equal Goal IDs) recorded unrouted, and whose assigner now resolves to a sender (a repaired legacy record) is told once, with reason `unknown` and an `id` of its own for that recipient; that notice is then the thread's last, so a later start does not repeat it. Nothing is read when no thread has a recorded sender. If a thread's last notice was dropped by the 500-entry limit, a later startup can report its current state again; receivers deduplicate on `id`.

## Headless operation

Persist the thread ID on disk and resume that exact native thread after service restart. A missing thread must be repaired explicitly rather than silently replaced. Configure a command source through the same per-thread endpoint or through the Automations editor; do not run a second foreground polling consumer. Use an absolute executable with stable event IDs, and keep source-specific authentication in the provider's private configuration. There is no requirement to keep a Goal or turn running just to receive future input.

On an idle existing native thread, the wake path retains its original shell
environment and caller scope; it does not mint or install a new shell caller
when resuming a loaded thread. The existing Linux caller binding can recover
its authorization by the token already held in that thread's shell, without
persisting the token itself. A failed or ambiguous native start remains an
offered event for receipt inspection; it is offered again only under the
unconfirmed-offer proof rule, never on elapsed time. A source-only
fix does not resolve a previously offered event or prove that a running host
has been updated.

Loading a saved thread fixes its shell environment for every later turn,
including Goal continuations the runtime starts on its own, so every load of a
thread that is not loaded carries the current `interpreter-app` launcher path
and server connection. `POST /api/agent/threads/:threadId/resume` uses the
thread's own existing caller and refuses when none is bound; wake input, other
input and a Goal resume by exact revision give the thread a fresh caller under
the same scope rules as a cold bind. A thread that is already loaded keeps its
live environment until it is next loaded.

Every load carries a shell environment policy. Without one the runtime would
give the thread's shell the whole service process environment, including the
operator bearer and provider keys. A thread loaded without a caller (its prior
callers' scope refuses a fresh one, or a fork of a narrower caller) gets the
scoped policy: exactly the carrier policy without `INTERPRETER_CALLER_TOKEN`,
`INTERPRETER_CLI_PATH` and `INTERPRETER_CLI_SERVER_CONNECTION`. The carrier
policy inherits only the runtime's allowlist of ordinary variables (`PATH`,
`HOME`, `LANG`, `USER`, `SHELL`, temporary directories and locale) and sets the
launcher `PATH`, shell init, runtime home and the forwarded `FAL_KEY`. On a
machine-run host (an `INTERPRETER_MACHINE_RUN_*` variable is set) it inherits
the whole environment except the host-only credentials: `WORKSTATION_WAKE_TOKEN`,
`INTERPRETER_LIVE_*`, `INTERPRETER_SUPERVISOR_*`,
`INTERPRETER_WORKSTATION_PASSWORD`, `INTERPRETER_WORKSTATION_SESSION_SECRET`,
`INTERPRETER_PUBLIC_THREAD_TOKEN`, `INTERPRETER_OVERLAY_DEBUG_TOKEN`,
`CLOUDSDK_AUTH_ACCESS_TOKEN`, `*_TICKET_KEY` and `*_GUEST_PASSWORD`. If no scoped policy can be built, or the
thread's load state cannot be read, nothing is resumed. A thread read as
loaded is resumed with the scoped policy too, because the runtime can load it
during that very resume: it unloads an idle thread that has no subscribers on
its own, and a resume with any configuration tears such a thread down at once
and loads it again with that configuration. A thread that is still loaded
refuses the policy and keeps its live environment (`[Unloaded thread carrier]`
with `"check":"loaded"` and `"next":"live_environment_kept"`). The resume is
never repeated without a policy: the input goes straight to the loaded thread,
since starting a turn never loads a thread. If the thread was unloaded or the
runtime restarted in between, the start is refused with
`CARRIER_CUSTODY_STATUS_UNSTABLE`, nothing is loaded or admitted, and the input
is offered again under the unconfirmed-offer rule; its next attempt loads the
thread scoped.

Before a carrier reaches a thread, the server checks that the exact thread is
not loaded: its status twice and the runtime's loaded list. It does not read
the thread's turns, so a long last turn, or one interrupted when the service
stopped, does not keep the thread from its carrier. A refusal is logged as
`[Unloaded thread carrier] {"threadId",...,"carrier":"custody_rejected","check",
"custodyStatus","attempt","next"}`, where `check` is `loaded`, `active_turn`,
`pending_approval`, `status_unstable`, `read_failed` or `resume_rejected`. A
`read_failed` or `status_unstable` check is retried up to three times within
the resume.

This changes earlier behaviour: a custody refusal now loads **nothing**, where
it used to load the thread without a policy, with the inherited environment and
without the app CLI. The operator sees the typed `[Unloaded thread carrier]`
line ending in `"next":"not_resumed"`; for an input, its wake event also carries
`failure.phase` `resume` and `failure.code` `CARRIER_CUSTODY_<CHECK>`; for a Goal
continuation, `[Goal continuation]` reports `continuation: not_started` with
cause `carrier_custody_<check>`. The thread stays unloaded until the next load
attempt: the refused input itself returns to `pending` and is offered again
after its ordinary backoff (one minute), and any later wake event, thread input
or Goal resume loads it the same way, with its carrier, admitting each input
exactly once. A held input stays held. Nothing retries a refused Goal
continuation on its own: its Goal stays active and the thread stays unloaded.
The operator need not act unless the thread should run before its next input:
then resume the Goal again (or send the thread an input). That load takes the
same checks and gives the thread its carrier, as for any later input. `carrier_refused` (no fresh caller for the prior
scope) still loads the thread, with the scoped policy and without the app CLI.

A loaded thread without a caller can gain its app CLI at its next turn without
a restart, if this service loaded it with the scoped policy:
`POST /api/agent/threads/:threadId/caller/bind-loaded` with JSON
`{"workspace":"/absolute/original/workspace","expectedGeneration":"sha256:..."}`
(the generation from a caller-policy read) and the `WORKSTATION_WAKE_TOKEN`
bearer, on loopback only; relayed requests are refused. It submits no input,
mints a caller with exactly the prior caller scope and adds only the three
caller variables and the launcher `PATH` to the thread's policy through the
runtime's caller-policy compare-and-swap. It is refused while a turn is active,
an approval or any input is pending, or an offered input's outcome is unknown.
The runtime can add those keys to a loaded thread's policy but cannot narrow
what the thread inherits, so a thread that was loaded with the inherited
environment (by an earlier release) is refused with `reload_required`: it gets
the scoped policy and its carrier when it is next loaded, normally at the next
service restart. The route, like the cold bind, reads the thread's latest turn
in full to prove it idle, and answers `native_unavailable` for a thread whose
latest turn has more than 200 items; such a thread gets its carrier at its next
load instead.

To verify a thread's shell without printing any value, run in that thread's
shell and read only counts:

```bash
for name in INTERPRETER_CALLER_TOKEN INTERPRETER_CLI_PATH INTERPRETER_CLI_SERVER_CONNECTION \
  WORKSTATION_WAKE_TOKEN INTERPRETER_LIVE_OPENAI_API_KEY INTERPRETER_SUPERVISOR_SIGNER_COMMAND; do
  printf '%s %s\n' "$name" "$(env | grep -c "^$name=")"
done
env | wc -l
```

A scoped thread with its carrier reports `1` for the first three names and `0`
for the others, and a short total; a thread loaded with the inherited
environment reports hundreds of variables.

The runtime child itself (and the `js_repl` kernel, which runs model-written
code) is spawned without the host-only names above; only the Workstation server
process reads them. Before this, a thread loaded with its carrier could still
report `1` for `WORKSTATION_WAKE_TOKEN`, `INTERPRETER_LIVE_OPENAI_API_KEY` and
`INTERPRETER_SUPERVISOR_SIGNER_COMMAND`: at each thread load the runtime writes
a shell snapshot (`shell_snapshots/<thread>.<time>.sh` under the runtime home)
by running the login shell with the runtime's own process environment, which
the thread's shell policy does not filter, and it sources that snapshot before
every command. The change takes effect when the service restarts and spawns a
new runtime; each thread then gets a clean snapshot at its next load. To check
the runtime without printing a value, as the service user or root:

```bash
pid=<runtime pid>  # the `interpreter app-server ... --listen stdio://` child of the service
for name in WORKSTATION_WAKE_TOKEN INTERPRETER_LIVE_OPENAI_API_KEY INTERPRETER_SUPERVISOR_SIGNER_COMMAND; do
  printf '%s %s\n' "$name" "$(tr '\0' '\n' < "/proc/$pid/environ" | grep -c "^$name=")"
done
```

Each name reports `0`; the shell check above then reports `0` for them too.

A fresh caller carries exactly the tool scope (tool profile and allowed tools)
of the thread's prior caller, so a restart never widens a restricted caller and
never leaves it without the app CLI. The prior scope is the live binding when
there is one; otherwise it is the tool scope and stored model shared by every
saved caller of the thread in the same workspace. A saved caller of the thread
in another workspace must have that same tool scope and is never revoked: only
older callers in the fresh caller's own workspace are replaced. A delegated,
window-scoped or other-workspace live caller, or saved callers that disagree
on tool scope or model, still refuse the fresh caller.

If an older saved thread has **no** usable CLI carrier, an authenticated
loopback operator may cold-bind the existing thread with
`POST /api/agent/threads/:threadId/caller/cold-bind` and JSON
`{"workspace":"/absolute/original/workspace"}` using the already-configured
`WORKSTATION_WAKE_TOKEN`. This submits no user input. It rejects a loaded or
active thread, any native/app queued input, pending approval or tab request,
pending/offered wake event, workspace mismatch, or prior callers whose scope
cannot be carried under the rule above; a restricted prior caller is replaced
by a fresh caller with the same scope. The server rechecks native custody before resuming and leaves the
existing model/provider settings unchanged. Do not use it to mutate a loaded
thread's shell environment or to dispose held events. A successful response
is **not** proof of model output or that the CLI tool catalog is available in
the next actual turn: inspect `interpreter-app` from that original caller and
then verify a separate new event/turn receipt. An ambiguous response requires
fresh read-only custody, not a blind second bind or input replay.

To temporarily stop new work from one configured source without deleting its record or pending events, POST on loopback to `/api/agent/threads/:threadId/wake-sources/:sourceId/pause`; POST to the corresponding `/resume` path when ready. These local same-origin mutations preserve the source's configuration, next time and sequence, and any pending/offered event. While paused, the dispatcher neither launches a new command nor offers that source's event to native admission; an input it had already offered is still admitted when its receipt appears, since that is an observation, not an offer. Its pending inputs wait in place; inputs of other sources and thread inputs on the same thread proceed in their own order and are not held behind them, so after resuming a paused source's input may follow inputs that arrived later. An input of the paused source that is already **offered** holds back the thread exactly like any other offered input (an offer of unknown outcome also prevents any new turn from being started on the thread); if the unconfirmed-offer proof returns it to pending while the source is paused, it then waits like the source's other pending inputs, and the thread's other inputs proceed. A command already running is **not killed**: pause waits for its output and durable event/error to settle, and waits for the preceding native-offer tick. A successful pause response includes `source` and a bounded `drain` object with `drained: true`, false command/offer in-flight flags, and that source's pending/offered event counts. A drain error leaves the source paused but is **not** a safe stop receipt. This source-specific response is not a global queue, native-turn, or external-provider lease: before stopping a service, separately inspect all sources, native offers/queues, active turns, approvals, and supervised work, then keep exact rollback custody. Pausing does not inspect, freeze or acknowledge an external provider queue, and a provider poll may have made an upstream message temporarily invisible. Do not use DELETE/PUT as a pause/restart substitute: DELETE cancels and discards pending input; PUT edits and resets timing. A paused source must be resumed before it can be edited. As with ordinary admission, verify the event's durable native `admitted` receipt before upstream acknowledgement.
