# Goals

A Goal is a durable objective attached to one OIX thread. It tells OIX what the
thread should continue working toward across long execution, tool use, and
context compaction. It is not a Workstation scheduler, a queue of replacement
jobs, or a browser polling mechanism.

Workstation is the control surface; OIX owns Goal state, continuation, token and
time accounting, compaction, and terminal status. Because the Goal belongs to
the thread, closing Workstation or a browser does not clear it. Continued work
still requires the OIX process and its persisted home to remain available.

## Create a Goal in Workstation

1. Start a conversation so OIX assigns the thread id.
2. Enter `/goal <objective>` in the composer. Workstation writes the native OIX
   Goal as `active` and does not send the slash command to the model.
3. The compact Goal card appears in the accessory stack immediately above the
   composer, alongside any active Plan card.
4. Use `/goal pause` or `/goal resume` for lifecycle changes. On a read-write
   host the card also lets you edit, pause, or resume the Goal. Clear is
   disabled because it could remove a newer Goal. Workstation rejects
   `/goal clear` locally without sending a request or a model message.

The bare `/goal` command reports its usage locally. Goal commands are available
after a thread id exists; read-only and public web surfaces show the same bottom
accessory location but do not expose mutation controls.

Goal creation has no implicit token budget. The HTTP API supports an optional
positive `tokenBudget` for callers that need one; omitting it lets OIX use its
normal account and runtime limits.

A useful objective is explicit about completion and quality. For example:

> Process every item in the input manifest, create a verified output for each
> one, maintain a durable progress index, and stop only when all items pass the
> acceptance checks.

Avoid objectives such as “keep busy” or “work on this forever.” A measurable
completion condition helps the agent recover after compaction, distinguish a
temporary blocker from completion, and audit what remains.

## Statuses

| Status | Meaning |
| --- | --- |
| `active` | OIX may continue pursuing the objective. |
| `paused` | Continuation is intentionally paused and can be resumed. |
| `blocked` | Progress requires outside input or a state change. |
| `usageLimited` | The account or provider usage limit stopped progress. |
| `budgetLimited` | The Goal's explicit token budget was reached. |
| `complete` | OIX determined that the stated objective is finished. |

`blocked`, `usageLimited`, and `budgetLimited` are failures to continue, not
successful completion. Workstation displays the native status rather than
inventing a second idle timer or supervisor state.

### Automatic resume after a model-capacity refusal

OIX blocks an active Goal when a turn fails with any error other than a usage
limit, including a temporary "Selected model is at capacity" refusal. For that
one class of failure (model at capacity or overloaded, or the provider
temporarily unavailable), the Workstation sidecar resumes the Goal on its own:
after about 30 seconds, then 2, 5 and 10 minutes, then every 15 minutes, for at
most two hours from the first such block. A turn that completes or runs for at
least five minutes starts the schedule over. Usage and quota limits are
handled by the usage-limit resume below; rate limits, authorization,
context-length, policy and interrupted turns are never resumed automatically.

The resume uses the same exact four-field revision transition as a manual
resume, so a Goal that someone resumed, paused, edited, cleared or replaced in
the meantime is never overridden. A pending resume is cancelled by any Goal
change, by any new turn on the thread, and when the sidecar stops. Each
scheduled, cancelled, completed or abandoned attempt is written to the sidecar
log with a `[goal-auto-resume]` prefix. The schedule is kept in memory only: a
Goal that is still blocked when the sidecar restarts stays blocked until it is
resumed.

### Automatic resume after a usage limit

OIX sets a Goal to `usageLimited` when a turn fails on the account's usage
limit, and never sets it back by itself. While any Goal is usage-limited, the
sidecar reads the account's current allowance every 5 minutes
(`INTERPRETER_USAGE_RESUME_INTERVAL_MINUTES`, at least 1) through the runtime's
`account/rateLimits/read`, a usage read that does not run the model. The
allowance counts as available when ordinary usage is allowed, or when the
account has credits and its spend control is not reached, even if every
included limit is used up. When it is available, the sidecar resumes up to 2
Goals per poll (`INTERPRETER_USAGE_RESUME_STEP`), threads with inputs waiting
first, then the longest stopped, with the same exact revision transition as a
manual resume (expected status `usageLimited`). When the allowance cannot be
read, it tries anyway after 5, 10 and 20 minutes and then every 30 minutes; a
resumed Goal that hits the limit again follows the same backoff. A Goal that
someone changed in the meantime is never overridden. The same Goal and thread
continue: inputs waiting only for a usage-limit backoff are offered on the
next wake pass, and nothing is replayed or dropped. An input admitted into a
running turn of a usage-limited thread also resumes its Goal once, under the
same bound of three resumes per Goal per hour as for a blocked Goal. A
delivered outcome or Goal notice (client message ID `outcome-<id>`) never
resumes a Goal and never records a notice. Before that resume, native custody
must show the input's turn still running. When the custody read fails or
returns no usable turn and status, the Goal is not resumed and the check is
retried with the input's saved record (attempt count, first failure, next
attempt and deadline, kept in `wake-sources.json` across restarts) after 1, 2,
4 and 8 minutes and then every 15 minutes. After 12 reads, or 6 hours from the
first failure, it stops reading and records one `resume_custody_unknown`
notice for the Goal's assigner naming the input, the failure class and the
attempt count; the Goal stays as it was and the input stays delivered. The
deadline is checked before every read, so a pass after a restart beyond it
sends that notice without reading custody. Before exhaustion, a readable
custody clears the record; after the terminal notice the record stays, no
further read is made, and the input remains delivered as it was. Usage-limited
Goals are found again at startup from threads with wake sources or recent
senders. Each poll and attempt is logged with a `[usage-resume]` prefix; a
poll counts `limited` (Goals seen `usageLimited`) apart from `other` (threads
tracked only because a turn failed on the limit), and every thread no longer
tracked is logged once as `dropped` with its reason (for example
`goal=blocked`, `goal=cleared`, `goal=none`).

If the revision read itself fails before custody, pending inputs waiting on
that thread share one failed observation, never a revision or a mutation.
The same backoff, 12-attempt cap and six-hour deadline apply across restarts.
Without a verified Goal identity the terminal notice is local:
`goalInputNotice: resume_revision_unavailable` on input custody. The admission
remains delivered, pending and fenced; nothing is sent to the input sender.
A prior custody retry keeps its original deadline and frozen notice target.

At startup and hourly, admissions older than seven days with no outstanding
handover move to a deduplication index. Pending, ambiguous, held, undated and
unwatched inputs stay live. The owner writes `wake-sources.json` even on
first initialization. Its optional `receipts` record commits the byte count
and SHA-256 of the valid prefix of `wake-sources.json.receipts`. Ignore an
uncommitted suffix. Missing or damaged committed data or a hot event that
duplicates a committed receipt stops startup.

For a managed switch, verify that both builds support the same paired format
and use the same data directory. Quiesce the owner and back up both files
together before starting the new reader. To roll back, drain the new owner
and open the **latest** pair in place with the verified rollback reader.
Do not restore the pre-switch snapshot: it lacks later admissions. If either
reader is unverified or the current pair is incomplete, stop the switch.

### Notices to the agent that assigned the work

When another agent host handed work to the thread (a sender-attributed task,
see [Thread wake sources](wake-sources.md#work-handed-over-by-another-agent-host)),
Workstation tells the agent that assigned the Goal when it settles as
`paused`, `blocked`, `usageLimited`, `budgetLimited` or `complete`, and once
more when a stopped Goal becomes `active` again. The assigner is bound once per
Goal, when the Goal is first observed: the one sender with a thread among the
inputs of the turn in which the Goal appeared, otherwise the thread's only
sender with a thread. Later senders to the thread never replace it. When no
sender named a thread, or several did, the Goal is unrouted: its notices are
recorded and listed but not delivered, whatever the status: a recent sender is
not entitled to a thread's Goal status by having written to it. A record bound
before Goal IDs were stored is kept for the Goal, with its sender, only when
the Goal was created before 2026-11-18, before any release could bind an
assigner; otherwise that Goal is unrouted. A Goal first seen more than 15
minutes after its creation is not bound from the thread's senders (see
[Thread wake sources](wake-sources.md#goal-notices)). A Goal on a thread that
never received attributed work is not reported.

A change must stay settled for 25 seconds, so a flapping Goal produces at most
one notice per settled state. A model-capacity block that the automatic resume
above has scheduled is reported once with reason `capacity_retry_pending`; its
outcome follows as an `active` notice when the resume works, or as a second
`blocked` notice with reason `model_capacity_exhausted` when it gives up.
Notices contain status words, the Goal's own times, its native Goal id and
revisions when the runtime reports them, and a fixed reason, never the
objective, and are delivered through the configured outcome return command.
At startup, Goals of recently attributed threads are read once so a change
that happened while the sidecar was down is still reported. See
[Goal notices](wake-sources.md#goal-notices) for the payload and reasons.

Separately from Goals, when an assigned turn completes or is interrupted
without an assistant message for the assignment, its return is classified
`closed_unanswered` and the assigner gets one
[unanswered assignment notice](wake-sources.md#unanswered-assignment-notice)
naming the return, thread and turn, so it can reconcile that specific result
with the owner instead of assuming it was delivered or re-sending it.

## Persistence and reconnection

Persist the OIX home directory and the workspace used by the thread. The OIX
rollout is the durable conversation record; Workstation loads the newest page
first and retrieves older history as the user scrolls upward. Each page is a
single bounded native turn read, so long conversations open as quickly as
short ones. Saved tool source and older reasoning are restored for the turns
being shown by reading only the end of the saved history, within a fixed
budget. The same thread
id restores its Goal after an app, renderer, or browser reconnect.

An authenticated browser Workstation uses these same Goal controls when its
host is read-write. A read-only host shows the objective and status but rejects
Goal mutations. An anonymous public publication receives only the objective
and status in its allowlisted snapshot. Create, edit, pause, or resume a
Goal from a trusted read-write Workstation connection.

## HTTP API

Workstation's trusted sidecar exposes native Goal operations at:

```text
GET    /api/agent/threads/:threadId/goal
PUT    /api/agent/threads/:threadId/goal
DELETE /api/agent/threads/:threadId/goal
```

`PUT` accepts `objective`, `status`, and optional `tokenBudget`. The read-only
host policy rejects `PUT` and `DELETE`, and the public relay does not forward
these routes at all. The OIX app-server methods for reading and updating a Goal
are `thread/goal/get` and `thread/goal/set`. Even on a read-write host, an
authorized `DELETE` returns HTTP 503 with `Cache-Control: no-store` without
calling OIX, regardless of any supplied revision.

### Conditional same-thread control

When supported by the selected native runtime and included in the current
thread's app-tool scope, the main agent can inspect the Goal's exact identity
without retrieving its objective:

```sh
interpreter-app tools builtin-interpreter interpreter_goal_revision_get --json '{}'
```

The result contains `goalPresent` and, when a Goal exists, a `revision` with
`goalId`, `status`, `missionRevision`, and `lifecycleRevision`. A missing native
revision is `read_unavailable`, not an absent Goal. For a paused or blocked
Goal, supply the **same** observed revision to
`interpreter_goal_resume` as `{"expected":{"goalId":"…","status":"paused","missionRevision":1,"lifecycleRevision":2}}`.
Native OIX atomically compares all four expected fields and resumes only the
same Goal; a lost response is `mutation_unconfirmed`. Re-read to reconcile it,
never blindly resubmit. These app tools require the verified original thread
and its allowed tool scope. A caller on another thread or a delegated agent
cannot use them. A GET followed by the legacy HTTP PUT is **not** a Goal CAS.

For a full mission longer than the native objective limit, the verified main
agent can use `interpreter_goal_document_create` with `{"document":"…"}` only
after an authoritative native read finds **no Goal** on its own thread. OIX
owns the managed file and atomically refuses a competing Goal insertion.
`interpreter_goal_document_get` reads the full native-managed mission back on
the same thread. A blocked Goal without a managed document is still an
existing Goal: create rejects it rather than replacing it. An ambiguous create
result is `mutation_unconfirmed`; read back before deciding what to do and
never automatically repeat the write. To edit an existing Goal, use the
native four-field expected identity/revision CAS via
`interpreter_goal_document_update` with `{"document":"…","expected":{"goalId":"…","status":"active","missionRevision":1,"lifecycleRevision":1}}`,
not create or legacy PUT. A conflict or lost response is
`mutation_unconfirmed`, and a subsequent read is required before any other
write.
These caller tools require both a selected runtime supporting managed Goal
documents and the verified original thread's normal tool binding; source
registration alone does not make them available in an installed session.
Read, create, and conditional edit do not cold-start or reconnect OIX; after
a disconnect they return unavailable or an unconfirmed mutation instead of
issuing another native write. Caller reads and writes have a bounded wait;
expiry does not cancel the underlying native call. After a timed-out create
or edit, reconcile by a separate fresh read rather than submitting it again.

For actual native background terminal observation on a supported OIX runtime,
`interpreter_native_terminal_list` returns bounded, paginated owner identifiers
for commands that have not exited in the calling thread. While a command is
listed, keep its exact `turnId`, `itemId`, `nativeProcessId`, and
`terminalGeneration` together. Pass them to `interpreter_native_terminal_status`
(optional `maxWaitMs` from 0 to 1000). It returns `running`, `exited`, or `unknown`,
output byte count/digest/cap and exit code, **never output text**. The command
and OS PID are not exposed. The selected OIX runtime must support the native
`thread/backgroundTerminals/list` and `/status` methods (0.0.59 or newer);
older runtimes and disconnected or mismatched owners fail closed. `unknown`
does not establish that a process has exited. After exit, the list no longer
shows that tuple, but an exact status read can still return the exit receipt
while the runtime retains it. A missing list entry does not mean the receipt
is gone. Do not assume the runtime retains receipts indefinitely or across
restart, and do not run a command again just to recover its receipt. Saved
`commandSessionSnapshot` and the last conversation message remain separate
historical observations.

## Programmatic task receipts

A task for an existing thread requires one stable `clientUserMessageId`. It is
retained in that thread's wake queue before it is acknowledged and delivered in
order with the thread's other inputs; see
[Programmatic input to an existing thread](wake-sources.md#programmatic-input-to-an-existing-thread).
A broken or ended progress stream, or a `503`, is not proof that the input was
lost: repeat the request with the **same** client ID and the same message,
which never submits a second input. The same ID with a different message or
sender is refused with `409`.

Use the authenticated, exact-thread and exact-client-ID custody read at
`GET /api/agent/threads/:threadId/submissions/:clientUserMessageId/custody`
to see whether the input is `pending`, `offered`, `admitted` (with its turn),
`held` or `refused`. Admission does not prove a model response, a command
result, or external delivery. Never retry with a different client ID. Saved
command records also do not establish whether an operating-system process
remains live.

The exact-thread native custody read exposes command item ID, opaque native
process ID, saved status, exit code, and bounded output digest/size from its
`commandSessionSnapshot`. Its `observationTurnId` and
`observationTurnStatus` identify the **last native turn actually read**;
`unavailable-no-native-turn` means no command observation was available.
If the latest turn exceeds 200 items, 32 commands or 16 MiB of aggregate
UTF-8 command output, a validated read still reports the queue and returns
`observation: "unavailable-over-limit"` with `sessions: null`, never a partial
or empty session list. `commandCount` and `inProgressCommandCount` count
saved command items in the entire turn. They do not establish quiescence.
Malformed or inconsistent commands, changing reads and timeouts still fail
the inspection; there is no retry with weaker checks.
Neither a previous conversational message nor that saved snapshot is a live
process observation. A consumer displaying a previous message must label it
historical rather than presenting it as the result of a newer turn.

## Enrolled supervisor peers

An operator can let an enrolled peer machine read and conditionally control
native Goals on this machine through `/api/interpreter-peer/threads/:threadId/…`.
The route is mounted only when all of these service environment settings are
present:

- `INTERPRETER_SUPERVISOR_VERIFY_URL`: the HTTPS verification endpoint, for
  example `https://verifier.example/v1/supervisor-verify`.
- `INTERPRETER_SUPERVISOR_VERIFY_AUDIENCE`: the exact origin of that URL, for
  example `https://verifier.example`.
- `INTERPRETER_SUPERVISOR_TARGET_COMPUTER`: this machine's enrolled name, for
  example `example-computer`.

For every peer request, Workstation forwards the caller's assertion to the
verifier and accepts only an exact grant for this machine, thread, and
capability. By default it proves its own machine identity with the host's cloud
instance identity.

A machine without a cloud instance identity can instead set
`INTERPRETER_SUPERVISOR_SIGNER_COMMAND` to a JSON array of 1 to 8 non-empty
strings: an argv with an absolute executable path, run without a shell, at most
1024 characters in total. When it is set, the cloud identity is never
requested. For each verification the command runs once and receives on
standard input:

```json
{"path":"/v1/supervisor-verify","bodyBase64":"<base64 of the exact request body>"}
```

It must exit 0 within 8 seconds and print at most 2048 bytes: one JSON object
with exactly the keys `version` (1), `sourceComputer` (the target computer
name above), `instanceId`, `controlGeneration`, `audience` (the audience above),
`method` (`POST`), `path` (the verification URL path), `bodySha256` (lowercase
hex SHA-256 of the body bytes), `issuedAtMs`, `nonce`, and `signature` (86
base64url characters). Workstation validates the object against the exact
request, then sends the same body with the proof in a request header and no
`Authorization` header. Proofs are single-use; any signer failure denies the
request. The header that carries the proof is named by
`INTERPRETER_SUPERVISOR_PROOF_HEADER`, a lowercase `x-` extension header name
of at most 64 characters chosen by the verifier's operator. The two settings
are required together. A present but invalid value of either, or one without
the other, disables the supervisor peer route entirely rather than falling
back to the cloud identity. An empty value is treated as unset.

`POST …/goal/resume` resumes a paused, blocked, or usage-limited Goal with the
native compare-and-swap on the caller's exact `expected` revision, and returns
`{ available: true, revision, continuation }`. The runtime continues an active
Goal only in a loaded thread, so after a confirmed swap Workstation loads a
thread that is not loaded. `continuation` reports the outcome: `loaded` (the
thread was loaded now and the runtime starts the Goal's next turn when it is
idle), `already_loaded` (the thread was loaded and idle), `already_running` (a
turn was already running; no second turn is started), or `not_started` (the
thread could not be confirmed loaded). `not_started` is still a successful
resume: the Goal is active, but nothing runs it until the thread is loaded, for
example by its next message. A stale revision returns `409` and never loads the
thread. The local Goal resume API and the automatic resume after a temporary
model-capacity refusal load the thread the same way.

`GET …/submissions/:clientUserMessageId` needs the `task:read` grant. For input
that went through the thread's input queue (a task sent to an existing thread),
it answers from that queue's record, keyed by the caller's own client ID:
`{ available: true, threadId, clientUserMessageId, input: { status, turnId?,
code?, parentThreadId? }, observation: "thread-input-queue-record" }`, with the
same statuses as the local custody read above and never the message. For any
other client ID (for example an interactive steer) it reports the submission
journal and saved native history as before.
