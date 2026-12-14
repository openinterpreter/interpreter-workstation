# Primary on iPhone (v1)

Primary is a native conversation ID per Simple workspace. On desktop, open
**Primary** from Advanced history or open Simple. Neither pairing nor reconnecting
changes desktop mode. Advanced conversations have an interface action on the right;
these projects are not the phone's workspace selector.

## Deployment boundary

Off by default. The desktop host may set INTERPRETER_PRIMARY_PORT (loopback)
and INTERPRETER_PRIMARY_PUBLIC_ORIGIN (a dedicated HTTPS origin). An optional,
different HTTPS host and loopback port serve only the selected running interface:
INTERPRETER_PRIMARY_PREVIEW_PUBLIC_ORIGIN and INTERPRETER_PRIMARY_PREVIEW_PORT.
Use dedicated, clean hosts, not ports on an existing host. Terminate TLS at a
trusted ingress that forwards each host exclusively to its own listener. Never
fall through to the general gateway, add a login redirect, cache responses,
record credentials, request bodies, query strings or cookies, or buffer event
streams. Never expose either loopback port directly. No host is provisioned by
enabling the Settings UI. General device pairing is a separate capability.

## Client contract

- Accept only the canonical configured HTTPS origin (optional non-default port)
  with exact path `/primary/pair`, no query, userinfo or additional components,
  and fragment `#code=` followed by 24 base64url characters. Display the host
  for confirmation. Keep the invitation only in memory. The landing script
  removes the fragment and needs a second explicit confirmation. POST
  `/primary/claim` consumes the code once within ten minutes. No redirect chain.
- Keep a separate persistent WebKit data store for each connection. The secure
  HttpOnly host-only SameSite=Lax cookie has a maximum lifetime of 400 days.
  Persist only connection metadata, never a URL containing an invitation.
  Save a connection only after the exact same-origin `GET /primary/` returns
  200, text/html, no-store and navigation completes. A successful shell load
  is not itself a live native thread receipt. On reopen navigate directly there.
- Do not permit other top-level navigation. An optional preview is a separate,
  authorized HTTPS iframe only; if its origin cannot be verified, deny the
  frame. The interface must not receive the shell's cookie. No arbitrary files,
  process actions, general IPC, or project or thread selectors are supported.
- Same-origin `GET /primary/events` streams scoped text history and running state.
  `POST /primary/message` accepts only a text field. The interface bridge permits
  only state-get, state-set and state-update, bound to the canonical project
  for this workspace and Primary ID. A global path or window override is not
  proof of ownership. Mutating requests require the exact Origin. Never retry
  an uncertain send automatically. `DELETE /primary/session` disconnects.
- 401: absent, expired or revoked. 403: prohibited. 409: workspace, conversation
  or project binding changed; explicitly pair again. 429: throttled. 503:
  unavailable. Never fall back to General pairing or a different conversation.

## Optional iPhone dictation in the Primary pill

The authenticated shell does not request audio, expose a microphone API or
send drafts over the interface bridge. Dictation requires a live Primary stream
and an iOS capability announcement. Only the isolated iOS main-frame listener
may request native confirmation, on a trusted tap at the authenticated shell.
Neither a DOM event nor a session ID is authorization. Never install a handler
in page JavaScript, the preview, pairing page or General.

- At document bubble, the trusted `#dictate` click has synchronously assigned
  `data-session` (fresh lowercase UUID). Prompt on every attempt. Stop
  (`#dictationStop`) retains the ID for the final result. Cancel
  (`#dictationCancel`), typing or completion removes it. Native must stop
  on ID removal/change, disconnect (`data-disconnected="true"`), navigation,
  teardown or loss of authorization.
- Native dispatches `primary-dictation` on the document with JSON string detail
  `{type,id,text?}`. Availability (`available` / `unavailable`) uses an empty ID.
  `started`, `partial`, `final`, `cancel` and `error` echo the attempt ID. Only
  partial and final carry text, always the full replacement, never audio.
- Test with synthetic input only. Verify permission refusal, Stop → editable
  final, Cancel → original selection, typing during a partial, late callbacks
  after switching or revocation, and a new attempt. No automatic send, logging
  or storage. Return in the composer never sends, including after IME input.
  Tap Send or activate the focused Send button to transmit the reviewed text.
  Run `node --import tsx --test scripts/fixtures/primarySend.browser.ts` with
  Chrome installed for the isolated Return and explicit activation matrix.
  A page test
  does not establish native isolation, consent, speech availability or audio
  lifecycle behavior.

## Restricted preview and shared state

The authenticated shell advertises a single HTTPS CSP frame-src and an
`X-Interpreter-Primary-Preview-Subject` only when preview is available.
Require the shell-initiated frame on that distinct host. A single-use GET
`/?interpreter_preview_ticket=t1.<subject>.<expirySeconds>.<nonce16>.<signature43>`
must match that subject. The 302 sets a host-only signed cookie and redirects
to clean `/`. The first clean GET consumes that exchange before requesting the
runner. Only a 200 HTML response, no-store and frame-ancestors limited to the
shell, can carry `X-Interpreter-Primary-Preview-Exchange` equal to the ticket
nonce. The proxy discards any runner-supplied proof and rechecks authorization,
runner identity and the original expiry before returning its own. Reject a
mismatch, cancellation, timeout or second navigation. A failed exchange needs
a new presentation; a cookie cannot revive a spent ticket.

The authenticated scaffold script exposes only window.Interpreter.state.
Visible mounted runtimes share one periodic read per document and refresh on
focus. Conditional writes compare the prior snapshot for set, or the prior
key tuple (empty array for absent; single value otherwise) for update under
a project lock. On conflict or lost acknowledgement, discard dependent edits
and reobserve; never resubmit automatically. An explicit read establishes the
direct caller's prior; only acknowledged direct writes advance it. Observation
reads and hook-owned writes never advance that separate prior. Without a read,
a direct update expects an absent key on either surface.

The desktop Simple canvas requests the exact workspace and Primary tuple,
including a null thread before first binding. Status pins the canonical path
and project ID. Every canvas state and presentation request carries that pin;
the server revalidates it before file access, before writes under the state
lock and before returning the result. It never retargets to a global path.
Replacing the canvas retires its pending replies. Desktop UI snapshots restore
presentation (focus, selection and scroll), never values or input events.
Persist form data with usePersistentState, not the presentation cache.

## Isolated verification

Run `bun test ./server/deviceConnections/primaryGateway.test.ts` and
`bun test ./server/deviceConnections/primaryDesktop.test.ts` with disposable
homes. Fixtures use fake workspaces, in-memory native responses, ephemeral
loopback ports and a temporary registry, not a user's profile.

Run `bun test ./server/utils/simplePreviewProxy.test.ts ./server/handlers/simpleApp.test.ts`
for exchange and persistence controls. Run
`pnpm exec vitest run --config vitest.config.ts src/components/simple/PrimaryScaffold.ui.test.tsx`
for two React mounts with the generated starter, both shipped bridges, simulated
parents and real temporary state files. The same suite exercises a controlled
input reopened with a stale UI snapshot. Also run the SimpleInterface UI suite
for stale frame replies and `bun test ./server/simpleProjects.test.ts` for
delayed canvas calls after workspace changes. This does not exercise a live WebView.

For a simulator acceptance run use two separate disposable desktop profiles and
two isolated pairs of trusted synthetic HTTPS hosts (one shell and one preview
per workspace, four hosts total). No General gateway or host trust changes.
In each, open Primary, start a distinct
synthetic stream, reveal the invitation in Settings and confirm on the phone.
Verify Advanced → Simple → Advanced during the stream, reopen the app and switch
between desktops. Compare the same native conversation ID, history and running
turn within each workspace. Change a Primary interface value and verify it on
the other surface without reload, then reverse direction. With one client stale,
change the same key elsewhere and verify the stale edit cannot overwrite it.
Open a second Advanced conversation's interface; its state
must stay independent. Check invalidation, expiry, session revocation, origin
and route refusal, stream closure and absence of links in persisted metadata.
Do not use or record real links. A fixture pass is not simulator acceptance.

## Disposable paired UI fixture

Run only with the matching iPhone `PairedWebKit` scheme on a fresh English,
headless iOS Simulator named `Disposable-Primary-<unique suffix>`. Build
the test first. Disable pasteboard sharing, screenshots, attachments and
diagnostic capture. No personal simulator, real profile, real link, General
gateway, DNS change or Mac trust change. Check that the following names
resolve to loopback on the simulator and ports are free on the Mac:

| Workspace | Shell | Restricted preview |
| --- | --- | --- |
| A | shell.pair-a.localhost:55674 | preview.pair-a.localhost:55675 |
| B | shell.pair-b.localhost:55679 | preview.pair-b.localhost:55680 |

Use one temporary server leaf PEM with all four DNS SANs (no wildcard),
its matching private key PEM, and an issuer trusted **only** inside this
disposable simulator. Keep these outside the checkout. The fixture does not
provision trust. From the verified Workstation root with locked dependencies,
Node 22 and a private temporary directory, run in the foreground:

```sh
TMPDIR="$PRIVATE_TMP" node --import tsx scripts/primary-simulator.ts "$UDID" "$LEAF_PEM" "$KEY_PEM"
```

Use the exact booted simulator UUID. Wait for **Fixture ready: A delivered**.
Run the single paired UI test once against that simulator, without clones.
Invitations go through simulator pasteboard stdin only: A first, then B
decoded from the actual QR PNG after A's claim. B's claim clears the input.
Never print or retain either payload. Stop on refusal; do not retry a claim.

For each workspace the initial turn runs until Edit and through the mode
switch. The fixture checks Advanced → Simple → Advanced Primary resolution on
one active subscription, refuses a stale write and commits the desktop return.
Only the component that initiated Edit can acknowledge that return on the
original stream. Require exactly A then B for initial subscriptions, each
acknowledged before advancing. Restore A after B's acknowledgement, revoke A,
then restore B. Any extra or out-of-order subscription through listener
shutdown permanently fails the run, even after a successful acknowledgement.
Expect both **same mounted interface** receipts, A's restored state and
revocation, then B's restored state. Require the separate, non-skipped UI test
to verify visible chat, interface, history and revoked-session refusal.

Always stop the fixture with SIGINT or SIGTERM after the case, including on
failure. Require exit 0 and **Primary fixture checks complete** for success.
Premature stop, failed pasteboard delivery or the ten-minute deadline fails
the fixture. Stop and timeout suppress pending invitation delivery and startup
readiness. The fixture drains listeners before clearing any remaining copied
invitation. Verify listeners closed, clear only the disposable pasteboard,
delete the simulator and remove owned temporary state, certificates, results
and build products. Report fixed stages and counts only.

The restricted gateway, preview exchange, bridge, React hook and file state
operations are real. The desktop settings, mode transitions and native history
are synthetic inputs to the production resolvers, not a running desktop UI or
model. This tests QR payload decoding, not camera capture.
