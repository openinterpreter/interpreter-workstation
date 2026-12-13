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
  state-get, state-set, state-update, ui-state-get and ui-state-set, bound to the
  selected project. Mutating requests require the exact Origin. Never retry
  an uncertain send automatically. `DELETE /primary/session` disconnects.
- 401: absent, expired or revoked. 403: prohibited. 409: workspace, conversation
  or project binding changed; explicitly pair again. 429: throttled. 503:
  unavailable. Never fall back to General pairing or a different conversation.

## Isolated verification

Run `bun test ./server/deviceConnections/primaryGateway.test.ts` and
`bun test ./server/deviceConnections/primaryDesktop.test.ts` with disposable
homes. Fixtures use fake workspaces, in-memory native responses, ephemeral
loopback ports and a temporary registry, not a user's profile.

For a simulator acceptance run use two separate disposable desktop profiles and
two trusted synthetic HTTPS origins. In each, open Primary, start a distinct
synthetic stream, reveal the invitation in Settings and confirm on the phone.
Verify Advanced → Simple → Advanced during the stream, reopen the app and switch
between desktops. Compare the same native conversation ID, history and running
turn within each workspace. Change a Primary interface value and verify it on
the other surface. Open a second Advanced conversation's interface; its state
must stay independent. Check invalidation, expiry, session revocation, origin
and route refusal, stream closure and absence of links in persisted metadata.
Do not use or record real links. A fixture pass is not simulator acceptance.
