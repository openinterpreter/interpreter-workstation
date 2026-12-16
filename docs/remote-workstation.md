# Workstation hosts, browser access, and read-only mode

Workstation is one application shell that can point at the computer running the
desktop app or at another computer running the Workstation sidecar. Tabs,
conversations, Goals, Explorer, and file viewers are shared. The transport
changes; the product does not become a separate viewer application.

Two settings describe a connection:

- **Host** chooses the computer: `local` or `remote`.
- **Access** chooses what the user may do: `read-write` or `read-only`.

They are deliberately independent. A signed-in browser can use a remote
computer read-write, while the same remote host can instead be started as a
read-only inspector. Read-only is an explicit host policy, not a guess based on
which routes happen to be available.

## One shell, one bridge

Renderer components import `src/ipc.ts` and call one typed Workstation bridge:

| Runtime | Request transport | Event transport | Computer |
| --- | --- | --- | --- |
| Desktop | Electron preload/IPC | Electron events | Usually local |
| Browser | HTTP under `/api` | `/api/events` SSE | Local or remote sidecar |
| Public publication | Allowlisted HTTP snapshot/file reads | Snapshot refresh | Remote sidecar through a relay |

Business logic stays in `server/handlers`. Electron handlers and HTTP routes
are transports around that logic. Components should not construct localhost
URLs or detect missing methods to decide whether a control is allowed. Use the
bridge for location and `isWorkstationReadOnly()` for access-aware UI.

Native desktop affordances such as an operating-system file picker still need
an Electron implementation. Their browser equivalent should use a browser-safe
workflow, not pretend that the browser can invoke a native dialog on its own
machine. Operations against the connected workspace, thread, settings, and
tools can use the shared HTTP transport.

## The connection contract

There are not separate desktop, browser, remote-viewer, or publication
products. Every Workstation renderer resolves the same three choices:

- **Endpoint** chooses the backend computer. Electron normally defaults to its
  local sidecar; a browser supplies an endpoint; either renderer may point at a
  remote endpoint.
- **Access** is `read-write` or `read-only`, enforced by the backend and
  reflected by the same shell.
- **Authentication** is whatever that endpoint requires. Anonymous access is
  valid only for a deliberately restricted read-only endpoint.

The endpoint advertises the capabilities it exposes. A private endpoint can
provide the complete Workstation API; an anonymous endpoint should expose only
an allowlisted conversation and workspace view. That is backend policy, not a
fourth renderer mode or a separate interface.

## Run a private browser Workstation

Build the renderer and start the sidecar on the computer whose workspace and
agent runtime should be used:

```bash
pnpm run build:renderer

export INTERPRETER_WORKSTATION_PASSWORD='use-a-long-random-password'
export INTERPRETER_WORKSTATION_SESSION_SECRET='use-a-separate-long-random-secret'

pnpm headless -- \
  --home /srv/workstation/oix-home \
  --workspace /srv/workstation/workspace \
  --host 0.0.0.0 \
  --port 5177 \
  --access read-write \
  --auth password
```

For a retained loopback-only agent host, explicit runtime flags configure the
default profile when the sidecar starts, even though it does not manufacture an
immediate task or conversation:

```bash
export OPENAI_API_KEY='...'

pnpm sidecar:node -- \
  --home /srv/workstation/home \
  --workspace /srv/workstation/workspace \
  --port 5177 \
  --profile-id retained-worker \
  --profile-name 'Retained worker' \
  --model gpt-5.6-sol \
  --reasoning low \
  --openai-api-key-env OPENAI_API_KEY \
  --approval-policy never \
  --sandbox danger-full-access \
  --network-access \
  --quiet-startup
```

The persisted profile records the environment-variable name rather than its
secret value. Subsequent tasks created through Workstation's HTTP API inherit
the profile. Subscription-backed hosts omit the programmatic OpenAI API flags
and use the OAuth profile already authenticated in their persistent home. In
both cases OIX remains Workstation's bundled execution runtime, not a parallel
host service.

### Versioned worker instructions

Pass `--worker-profile /absolute/path/worker-profile.json` to the standalone
sidecar. This is a trusted operator input, not a model profile, credential,
task option or remote setting. Omit it for a normal unprofiled session.
Use a regular UTF-8 file (no BOM, maximum 65,536 bytes) with exactly these fields:

```json
{
  "schemaVersion": 1,
  "profileId": "build-worker",
  "profileVersion": "1.0.0",
  "instructions": "Use isolated builds. Verify the result before reporting completion."
}
```

IDs are lowercase hyphen-separated alphanumeric slugs starting with a letter.
Versions are three numeric components without leading zeros. Both are limited
to 64 characters. Bump the version when changing instructions. Set
`AGENT_HOST_WORKER_PROFILE_SHA256` to pin the lowercase SHA-256 of the **file
bytes**, including whitespace. A missing, malformed or mismatched pinned
manifest prevents startup. Keep secrets out of instructions.

The process reads one snapshot before serving requests. It appends that
contract to developer instructions on native start, resume, fork and tool
threads. Native children use the runtime's inherited developer instructions;
do not configure a child instruction replacement. There is no hot reload.
For rollout or rollback, replace the manifest and pin as a pair, drain existing
work and restart through the normal service lifecycle.

With the wake bearer on unforwarded loopback, `GET /api/agent/runtime/version`
returns the application version, `runtimeInstanceId`, and
`initializedOwnerGeneration` (null without an initialized connection; zero
is valid). Compare the instance and generation together. This observation does
not start the runtime or establish binary provenance, thread ownership, or
account authentication. Profiled runtime and custody responses include
`profileId`, `profileVersion` and `profileSha256`, never the instructions or
manifest path. Compare all three to the expected deployment before relying on
the configuration. Missing metadata does not prove a match.

`wakeReceiptFormat` is the integer `1` only when the paired wake ledger is
initialized, durable and not draining. A missing or null value cannot
authorize a switch. This field does not verify the runtime generation, the
rollback build or the files on disk. Verify both readers independently and
follow the [wake ledger rollback procedure](goals.md) using the latest pair.

### Isolated first startup (Linux, Bun with glibc)

Only a dedicated supervisor can use `--landing-fd 3`. Before exec it must
quiesce all writers, verify both compatible readers, pin the executable at
an absolute `INTERPRETER_OIX_PATH`, select the existing application data
directory and home, and supply the worker profile and its SHA-256 pin.
No task, config override or missing hot ledger is accepted. This is not a
read-only dry run: the owner claims the ledger, migrates and saves the pair.
On local Linux storage, compatible Bun workers hold the same nonblocking
kernel lock on the data directory from the first slot check through every
publication, including first claims and stale replacements. A live owner
can only retire its own claim by moving the directory away after draining;
no other starter can refill the slot during recovery. Interruption can leave an unreferenced
staging or retired directory; neither name grants authority. An incomplete
legacy owner or a legacy recovery sentinel requires separate operator
resolution. Never remove an unknown claim or run mixed writers.
The single stdio runtime may initialize its home, database and plugins.
Only initialize and the initialized notification are sent; the latter has
no acknowledgement. Persisted remote control is disabled for that child.

Inherit one connected unnamed nonblocking Unix stream socket on fd 3.
The child sets close-on-exec before preparation. Before importing the
server or starting dispatch, it sends a compact JSON READY line with
`type`, a fresh 32-byte lowercase hex `nonce`, the instance, initialized
generation, receipt format, three profile fields and `isolated:true`.
The supervisor must independently verify the process, executable, ownership,
ledger and rollback slot. Reply exactly once on that socket with compact JSON
in field order `type` (RELEASE), `nonce`, `runtimeInstanceId`,
`initializedOwnerGeneration`, followed by LF and write-half shutdown.
Frames are under 4096 bytes including LF. The child rechecks the same tuple
before release. ACK echoes those four fields with type ACK and means
committed, not HTTP-ready. A lost ACK is ambiguous: never replay.

For an isolated migration that must **never** serve, the pinned launcher
selects `--landing-fd 3 --landing-close-only` with the same pinned
`--worker-profile`. Both slots must support this mode. READY ends with
`"isolated":true,"closeOnly":true`; ordinary READY omits the second field.
Verify the mode as well as the full identity and profile. Do not negotiate
or fall back between modes. In this mode the only valid reply is compact
ASCII JSON in field order `type` (CLOSE), `nonce`, `runtimeInstanceId`,
`initializedOwnerGeneration`, then exactly one LF and write-half shutdown.
RELEASE, extra bytes, bare EOF and replay are refused.

After rechecking the live tuple and receiving EOF, the child ends its
initialized app-server's stdin and waits for a successful exit **and**
stdio close. It then verifies and retires only its exact wake claim under
the publisher lock. Only then does it echo the four fields with type CLOSED,
LF and EOF and return before launcher creation, server import or dispatch.
CLOSED is not permission to serve. Within the same 30-second supervisor
deadline verify the exact frame and EOF, clean process exit, independent
process and owner drain and the final ledger seal. An incomplete or
ambiguous exchange is a stop, not evidence of retirement or permission
to retry. Never replay an outstanding offer or remove an uncertain claim.

Use a hard 30-second supervisor deadline including exec, setup and exchange
and reap the whole process group on failure. The in-process deadline cannot
interrupt a blocked filesystem or scheduler. On interruption keep the latest
pair in place for compatible recovery, never a legacy reader or a stale
backup. This protocol does not itself authorize a switch.

When launching from source, the sidecar serves `dist/` if it contains the
built renderer. Set `INTERPRETER_WORKSTATION_RENDERER_DIR` to an absolute build
directory when the service starts from another working directory. A packaged
sidecar serves the renderer placed beside its executable.

Open the browser shell with an explicit connection contract:

```text
https://workstation.example/?surface=workstation&access=read-write&auth=password
```

For a read-only host, start it with `--access read-only` and open the same URL
with `access=read-only`. The browser and host must agree; Workstation refuses to
mount the shell when access or authentication settings do not match.

The sidecar rejects a non-loopback bind unless both access and password
authentication are explicit. Put TLS in front of it and keep the port private
to the reverse proxy or service network. The recommended deployment is
same-origin: serve the renderer and proxy `/api` to the sidecar under one HTTPS
origin. This gives browser session cookies predictable behavior and avoids a
broad CORS policy.

If a separate UI origin is unavoidable, list exact origins in
`INTERPRETER_WORKSTATION_ALLOWED_ORIGINS` and set
`INTERPRETER_WORKSTATION_SECURE_COOKIE=1`. Do not use wildcard origins with
credentialed requests. Modern browser cookie privacy makes a same-origin proxy
the more reliable design.

The `endpoint` query parameter can point a static renderer at another API
origin:

```text
https://app.example/?surface=workstation&endpoint=https%3A%2F%2Fhost.example&access=read-write&auth=password
```

Use it for development or controlled deployments; prefer a same-origin proxy
in production.

## Simple mode from another device

Simple mode's generated interface is served by the project's own Next.js dev
server on a dynamic loopback port. It has no base path, so it cannot share the
shell's origin; a browser on another device needs a second origin for it.

Two origins are therefore required, each mapped by an authenticating HTTPS
front to a loopback port on the host:

| Public origin | Loopback target | Serves |
| --- | --- | --- |
| Shell, for example `https://workstation.example` | The sidecar port, for example `127.0.0.1:5177` | Renderer, `/api`, `/api/events` |
| Preview, for example `https://preview.workstation.example` | The preview proxy port, for example `127.0.0.1:5178` | The running Simple project, including its WebSocket |

Configure the sidecar:

```bash
export INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT=5178
export INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN='https://preview.workstation.example'
```

- `INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT` makes the sidecar listen on
  `127.0.0.1:<port>` and forward every request and WebSocket upgrade to the
  currently running Simple project server. It rewrites `Host` and `Origin` to
  the project's loopback address so the dev server accepts them, streams
  bodies in both directions, and answers `503` while no project is running.
  It always binds loopback.
- `INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN` is the absolute `https://` origin
  the front maps to that port. When a request reaches the sidecar on a
  non-loopback `Host` (or `X-Forwarded-Host`), the interface URL returned to
  the renderer uses this origin. Requests on a loopback host, including the
  desktop app, keep the loopback URL. It requires the port variable.

The front must preserve the browser's `Host` header or send
`X-Forwarded-Host`, and must pass WebSocket upgrades to the preview origin.
The project server always reaches the sidecar over loopback, whichever
address the browser used.

The shell's session cookie is not sent to the preview origin inside a frame,
so the preview protects itself. When the public origin is set, the interface
URL carries a signed ticket that is valid once, for thirty seconds. Tickets are
issued only to a paired device (through the device gateway below) or to a
browser signed in with password authentication; any other request receives no
preview URL, so a host whose front authenticates the shell without password
mode shows no interface preview on other devices. The preview proxy exchanges
the ticket for its own cookie (`HttpOnly; Secure; SameSite=None; Partitioned`,
twelve hours) and redirects to the same URL without the ticket. Every later
request and WebSocket upgrade needs that cookie; anything else receives `401`.
A ticket or cookie issued to a paired device stops working when the device is
revoked, and one issued to a password session stops working when that session
expires. When the device gateway is configured, preview responses carry
`Content-Security-Policy: frame-ancestors <gateway public origin>`, so only that
origin can frame the preview. Tickets are signed with
`INTERPRETER_WORKSTATION_SESSION_SECRET` when it is set, otherwise with a
random key the sidecar keeps in its data directory. Without the public origin
the preview proxy adds no authentication and is reachable only on loopback.

The sidecar's own port does not authenticate loopback requests in the default
local mode. The front must authenticate the shell origin (or use password
mode or Connect a device below), and both ports must stay private to the
host.

A project server never receives the front's credentials. The preview proxy
forwards an allowlist of request headers (content negotiation, conditional and
range requests, fetch metadata, client hints, Next.js and WebSocket headers)
and drops everything else, including `Authorization`, forwarded-identity
headers and any custom header, for requests and WebSocket upgrades alike.
Cookies a project sets are stored in the browser under an
`interpreter_preview_app_<project scope>_` prefix, without a `Domain`
attribute, and only cookies with that project's prefix are returned to it
under their original names. All projects share the one preview origin, so the
scope is derived from the project: a project *server* is never sent a cookie
it did not set, and selecting a different project never sends its server the
previous project's cookies.

That is a boundary for what the proxy forwards, not isolation between
projects in the browser. Every project's pages run on the same preview origin,
so page script in one project can read and write the origin's script-visible
cookies (any cookie without `HttpOnly`, whatever its prefix or `Path`), local
storage and other origin-scoped state, including another project's. Projects
on one Workstation belong to the same person and are not treated as mutually
untrusted; isolating them from each other would need a separate origin per
project. Two consequences for a deployment: the front's own session cookie on
the preview origin must be `HttpOnly`, because project page script shares that
origin, and a project should mark any cookie it does not want other projects'
pages to read as `HttpOnly`. A cookie written by page script rather than by the project
server is not sent to it, and a project that depends on a custom request
header does not receive that header through the preview origin.

GPT Live voice normally uses the default OpenAI profile's key or
`OPENAI_API_KEY`. A host that signs in with a subscription can set
`INTERPRETER_LIVE_OPENAI_API_KEY` instead; it is used only for GPT Live
sessions and does not affect model-provider detection.

Focused agent runs started by a generated interface and composer draft sync
are currently available only in the desktop app.

## Connect a device

Connect a device pairs another device, first a phone's web browser, with this
Workstation. The device opens the same interface (Simple mode with its chat
pill, voice and generated interface) against this computer's backend and the
same durable conversation. It is another window of the same agent, not a
separate app, conversation or agent. The person holding the device does not
sign in or set up a network.

Pairing produces one link, `https://<gateway origin>/pair#code=<code>`, and a
QR code of that link. Anyone holding the link before it is used gets full
access to this Workstation, so by default it is shown only on the Workstation
itself:

- The bridge methods `deviceConnections.create` (returns `link`, `expiresAt`
  and `qrSvg`) and `deviceConnections.pending` (unclaimed, unexpired links)
  serve this Workstation's own interface
  (`POST /api/ipc/deviceConnections/<method>`). They are refused for a request
  from a paired device.
- The agent tool
  `interpreter-app tools builtin-interpreter interpreter_device_connection_create`
  creates a connection but returns only `{created: true, expiresAt, note}`; the
  link waits in `deviceConnections.pending` for the person at the Workstation.
  Content the agent reads (a web page, an email, a file) therefore cannot make
  it hand a working link to someone else.
- An unattended host whose agent is the one that sends the link to its owner
  can set `INTERPRETER_DEVICE_GATEWAY_AGENT_LINKS=1`. The tool then also returns
  `link`, `qrSvg` and `qrSvgPath` (an SVG file of the QR code). This trades that
  protection for convenience: anything that can steer the agent can ask it to
  create and disclose a link, so enable it only when the agent's inputs are
  trusted or its outbound channels go only to the owner.

`interpreter_device_connections_list` and `interpreter_device_connection_revoke`
(and `deviceConnections.list` and `deviceConnections.revoke` on the bridge)
list device metadata and disconnect devices. A paired device can disconnect
only itself. The tools refuse with an explanation when the gateway is not
configured.

### Configure the device gateway

```bash
export INTERPRETER_DEVICE_GATEWAY_PORT=5179
export INTERPRETER_DEVICE_GATEWAY_PUBLIC_ORIGIN='https://workstation.example'
export INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT=5178
export INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN='https://preview.workstation.example'
```

`INTERPRETER_DEVICE_GATEWAY_PORT` starts a second listener in the sidecar on
`127.0.0.1:<port>`; it always binds loopback. Each variable requires the
other. The two preview variables are needed for the generated interface to
appear on the device; without them the device still gets the conversation,
but the interface frame points at a loopback address it cannot reach. The sidecar's main listener, its port and its policy are unchanged, so
local tools keep using it as before. Any HTTPS tunnel or reverse proxy then
maps two public origins to loopback ports:

| Public origin | Loopback target | Serves |
| --- | --- | --- |
| `INTERPRETER_DEVICE_GATEWAY_PUBLIC_ORIGIN` | `127.0.0.1:<INTERPRETER_DEVICE_GATEWAY_PORT>` | Pairing page, renderer, `/api`, `/api/events`, WebSocket upgrades |
| `INTERPRETER_SIMPLE_PREVIEW_PUBLIC_ORIGIN` | `127.0.0.1:<INTERPRETER_SIMPLE_PREVIEW_PROXY_PORT>` | The running Simple project, including its WebSocket |

The tunnel must pass WebSocket upgrades and must not buffer server-sent
events. It does not need to authenticate either origin. Using two subdomains
of one registrable domain keeps the preview frame same-site with the shell,
which browsers that restrict cookies in cross-site frames handle more
reliably. This change does not create or manage tunnels.

### What happens on the device

Opening the link loads a small pairing page. Its script reads the code from
the URL fragment, which the browser never sends to a server, removes it from
the address bar, and exchanges it for a device cookie
(`__Host-interpreter_device_session`, `HttpOnly; Secure; SameSite=Lax; Path=/`,
about 400 days). The page then opens the normal shell at
`/?surface=workstation&access=<host access>&auth=password`. The gateway
answers the shell's connection check as an authenticated session, so no
password form appears. An expired or used link shows a short message asking
for a new one.

The gateway streams every other request, server-sent events and WebSocket
upgrades to the sidecar over loopback. It removes client copies of its
identity headers and adds the device id, so messages typed or spoken on the
device use the same routes as the desktop composer. Every route that submits
user text (start, steer, programmatic tasks and the message queue) labels it
with the device name (`[From Phone]`, or `[From GPT Live on Phone]` for
voice), the label Simple mode already uses for other input sources. Routes
reserved for this computer (wake events, custody inspection, channel binding)
refuse requests that arrive through the gateway or any proxy that sets
`X-Forwarded-Host`.

### Security model

- A paired device has the same access as the person at the desk: read-write
  unless the host runs read-only. Pair only devices you control.
- Codes are random (144 bits), single use and expire after 10 minutes. They
  are compared by hash in constant time. Wrong codes never lock out or discard
  valid ones: guessing is not feasible at that length, and the gateway sits
  behind a tunnel whose socket address does not identify the sender, so a
  lockout would only let anyone block pairing.
- The host stores each device's id, label, kind, creation and last-activity
  times and a SHA-256 hash of its secret in the app config, never the secret.
  Settings and device lists return the metadata only.
- Without a valid, unrevoked device cookie the gateway answers `401` with no
  detail. State-changing requests and WebSocket upgrades must also come from
  the gateway's public `Origin`. Requests a browser marks `Sec-Fetch-Site:
  cross-site` or `same-site`, or that come from the preview origin, are
  refused, except a top-level navigation to `/pair`.
- HTML the gateway serves or forwards carries `frame-ancestors 'none'` and
  `X-Frame-Options: DENY`, and `Access-Control-Allow-*` headers are removed.
- Revoking a device (`interpreter_device_connection_revoke`) refuses its next
  request, including its preview, and closes its open event streams and
  WebSockets. Signing out on the device revokes it too.

Limits: a device credential does not expire on its own; revoke the device to
end its access. The preview proxy rewrites `Host` and `Origin` to the
project's loopback address, so a project server cannot tell which public
origin a request came from. An agent with unrestricted shell access on the
host can read local secrets, including the app config and, when agent links
are enabled, the QR files it wrote.

Not yet available: a Settings panel for devices, native device apps, and
built-in tunnel management.

## Authentication and access enforcement

`GET /api/workstation-connection` returns only the connection descriptor. With
password authentication, the login form exchanges the password at
`POST /api/workstation-connection/session` for a signed, expiring, HttpOnly
cookie. The password and signing secret remain on the host.

The server enforces access before normal application routes:

- unauthenticated private API and SSE requests return `401`;
- state-changing requests require an allowed `Origin`;
- read-only hosts reject mutation routes with `403`;
- browser controls are also removed in read-only mode, but hidden controls are
  not the security boundary.

A private read-only connection is still allowed to inspect data available to
the signed-in Workstation user. It is a mutation boundary, not a redaction
boundary. Use the publication protocol when content must be reduced to a small
anonymous allowlist.

## Anonymous read-only backend

The public surface is explicit:

```text
?surface=workstation&endpoint=/api/publication&access=read-only&auth=none
```

The normal Workstation shell renders the connection. The conversation is an
ordinary agent tab, permitted files open in ordinary file tabs, and closing
every tab shows the normal empty-tab surface where the active conversation can
be reopened. `surface=remote-workstation` remains only as a compatibility alias
for existing embeds and should not be used for new deployments.

The browser-facing relay exposes exactly three reads:

| Browser request | Private sidecar route | Purpose |
| --- | --- | --- |
| `GET <endpoint>/snapshot` | `GET /api/public-thread/snapshot` | Conversation and Goal |
| `GET <endpoint>/workspace?path=...` | `GET /api/public-workspace?path=...` | Lazy directory listing |
| `GET <endpoint>/file?path=...` | `GET /api/public-workspace/file?path=...` | One published file |

The relay adds the private bearer token upstream. Never place that token in the
query string, browser bundle, iframe attributes, or browser storage.

To render this publication in an independent interface instead of the shared
Workstation shell, use the versioned [publication API contract](publication-api.md).
It documents message schemas, pagination, polling, files, errors, compatibility,
and includes a framework-free client.

## Worked example: publish one existing thread on a fresh host

This example uses two HTTPS names. `viewer.example.com` serves the
repository's standalone viewer page, and `publication.example.com` serves only
the three read endpoints. Replace both names with DNS names you control. The
sidecar, its persistent OIX home, and the published files live on this host;
the relay is not an OIX app-server and cannot create a thread. Start with a
thread that already exists in the persistent `--home` below. Review its content
and the dedicated publication directory before making them public. Do not
publish an entire home or workspace.

On Linux, start from a recursive checkout of Workstation with Node 22, pnpm 9,
Bun, Caddy, OpenSSL and jq installed. From the repository root, install the
locked dependencies, download the pinned OIX runtime, and create the private
state, agent workspace, and publication directories. Keep the OIX home and
private state outside the agent's workspace and publication root.

```bash
pnpm install --frozen-lockfile
pnpm run download:oix -- --current-platform
sudo install -d -m 0700 -o "$USER" /srv/workstation/state
sudo install -d -m 0700 -o "$USER" /srv/workstation/oix-home
sudo install -d -m 0700 -o "$USER" /srv/workstation/workspace
sudo install -d -m 0755 -o "$USER" /srv/workstation/published
sudo install -d -m 0755 -o "$USER" /srv/workstation/viewer
install -m 0644 examples/publication-viewer/index.html /srv/workstation/viewer/index.html
printf 'Published files only\n' > /srv/workstation/published/README.txt
```

To create a sample thread on an empty host, follow [Run a private browser
Workstation](#run-a-private-browser-workstation) with `--host 127.0.0.1`,
`--home /srv/workstation/oix-home` and `--workspace /srv/workstation/workspace`. Open
the private shell locally at `http://127.0.0.1:5177/?surface=workstation&access=read-write&auth=password`
or use a private management tunnel. Sign in to the shell, configure an OIX
profile using your own provider account, and complete one short conversation
with content you intend to publish. From that signed-in browser session,
open `http://127.0.0.1:5177/api/agent/threads` and copy the matching
`data[].id`. You can also use the thread ID returned when creating an
existing conversation. Stop the initial sidecar before starting the publication
instance below on the same port. Confirm that the chosen ID refers to a
persisted thread in this exact OIX home. Use the thread ID instead of a display
title, Goal ID, turn ID, or an ID from another host. The list may be paginated,
and an empty or incomplete response is not evidence that a thread does not
exist. Write the verified ID as a single line to the configured file using an
atomic same-directory rename; replace `YOUR_VERIFIED_THREAD_ID` below:

```bash
THREAD_ID='YOUR_VERIFIED_THREAD_ID'
case "$THREAD_ID" in
  ''|*[!A-Za-z0-9_-]*) echo 'Invalid thread ID' >&2; exit 1 ;;
esac
test "${#THREAD_ID}" -le 200 || exit 1
tmp=$(mktemp /srv/workstation/state/.public-thread-id.XXXXXX)
chmod 0600 "$tmp"
printf '%s\n' "$THREAD_ID" > "$tmp"
mv -f "$tmp" /srv/workstation/state/public-thread-id
```

Configure all six publication settings for the sidecar (in its private service
environment in a persistent deployment). The cache is a private durable
snapshot, **not** a file under the public workspace root. Create one random
relay token in a mode-0600 file outside the published directory; supply the
same value privately to Caddy as `PUBLIC_RELAY_TOKEN`. Never put its value in a
URL, repository, browser bundle, or world-readable environment file:

```bash
export INTERPRETER_PUBLIC_THREAD_ID_FILE=/srv/workstation/state/public-thread-id
umask 077
openssl rand -hex 32 > /srv/workstation/state/public-relay-token
export INTERPRETER_PUBLIC_THREAD_TOKEN="$(cat /srv/workstation/state/public-relay-token)"
export INTERPRETER_PUBLIC_THREAD_TITLE='Published conversation'
export INTERPRETER_PUBLIC_THREAD_CACHE_FILE=/srv/workstation/state/public-thread-cache.json
export INTERPRETER_PUBLIC_WORKSPACE_ROOT=/srv/workstation/published
export INTERPRETER_PUBLIC_WORKSPACE_NAME='Published files'

unset INTERPRETER_PUBLIC_THREAD_ID
pnpm headless -- \
  --home /srv/workstation/oix-home \
  --workspace /srv/workstation/workspace \
  --host 127.0.0.1 \
  --port 5177
```

Set `INTERPRETER_PUBLIC_THREAD_TOKEN` in the sidecar's private service
environment before starting it. Alternatively, set
`INTERPRETER_PUBLIC_THREAD_ID` directly instead of unsetting it and setting
the ID file. A nonempty direct setting takes precedence over the file.
The file form is useful when an
operator must atomically change the published persisted thread without
reconfiguring the service. Restart the sidecar after changing its environment;
the file itself is read at request time.

Install Caddy, configure DNS and HTTPS for both names, and give its service
the private `PUBLIC_RELAY_TOKEN` environment variable. The Caddyfile below
serves the standalone viewer from the directory above.
Expose only TCP 443 to the public internet. Keep port 5177 bound to loopback
and block public access to all other ports, including 80. With both names
pointing to Caddy and TLS reaching it directly, automatic HTTPS can issue
certificates using TLS-ALPN on 443. See [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https).

```caddyfile
{
    auto_https disable_redirects
}

(publication_upstream) {
    reverse_proxy 127.0.0.1:5177 {
        header_up Authorization "Bearer {$PUBLIC_RELAY_TOKEN}"
        header_up -Cookie
        header_down -Access-Control-*
    }
}

viewer.example.com {
    root * /srv/workstation/viewer
    file_server
}

publication.example.com {
    header Access-Control-Allow-Origin "https://viewer.example.com"
    header Access-Control-Allow-Methods "GET, HEAD, OPTIONS"
    header Access-Control-Allow-Headers "Content-Type"
    header Vary "Origin"
    @options {
        path /snapshot /workspace /file
        method OPTIONS
    }
    @snapshot {
        path /snapshot
        method GET HEAD
    }
    @workspace {
        path /workspace
        method GET HEAD
    }
    @file {
        path /file
        method GET HEAD
    }
    @known path /snapshot /workspace /file
    route {
        handle @options {
            header Allow "GET, HEAD, OPTIONS"
            respond "" 204
        }

        handle @snapshot {
            rewrite * /api/public-thread/snapshot
            import publication_upstream
        }

        handle @workspace {
            rewrite * /api/public-workspace
            import publication_upstream
        }

        handle @file {
            rewrite * /api/public-workspace/file
            import publication_upstream
        }

        handle @known {
            header Allow "GET, HEAD, OPTIONS"
            respond "Method Not Allowed" 405
        }
        handle {
            respond "Not Found" 404
        }
    }
}
```

For an initial foreground check, run this in a second terminal as the same
user, with permission to bind TCP 443. For a persistent Caddy service, supply
the same value through its restricted service environment and reload Caddy.
Keep the private state directory accessible only to the sidecar user.

```bash
export PUBLIC_RELAY_TOKEN="$(cat /srv/workstation/state/public-relay-token)"
caddy validate --config Caddyfile
caddy run --config Caddyfile
```

Open the viewer to see the conversation.

```text
https://viewer.example.com/?endpoint=https%3A%2F%2Fpublication.example.com
```

The standalone page fetches `https://publication.example.com/snapshot`.
The relay also supports browsing via `/workspace` and opening published files
via `/file?path=README.txt`. The example sets CORS for the exact viewer origin.
For a richer viewer, use the maintained component with the same publication
endpoint and set the CORS origin to the renderer's origin. Confirm in the
browser's network panel that requests carry no bearer token.
[Maintained conversation component](publication-api.md#use-the-maintained-conversation-component)

Verify behavior before sharing the viewer URL:

```bash
base=https://publication.example.com
curl -fsS "$base/snapshot?limit=1" | jq '{threadId, schemaVersion, title}'
curl -fsS "$base/workspace" | jq '{name, capabilities, entries}'
curl -fsS "$base/file?path=README.txt"
curl -fsSI "$base/file?path=README.txt"
curl -si -X OPTIONS -H 'Origin: https://viewer.example.com' \
  -H 'Access-Control-Request-Method: GET' "$base/snapshot"            # 204
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$base/snapshot"    # 405
curl -sS -o /dev/null -w '%{http_code}\n' "$base/api/agent/threads"  # 404
curl -sS -o /dev/null -w '%{http_code}\n' "$base/file?path=../state/public-thread-id" # 400 or 404
```

Confirm `threadId` equals the verified file value, the expected Goal and
messages render in the viewer, the listing contains only reviewed published
files, and the browser's composer/Goal edits/approval/terminal controls are
absent. Test mutation denial at the relay (POST is 405; private API paths are
404), not only by looking at disabled UI. An upstream `401` means the two
service token values differ; `503` means the thread/configuration is not ready.
Do not work around those errors by exposing the private sidecar. The server
rejects traversal and symlink escapes, omits special files, caps response
sizes, allowlists preview MIME types, and exposes no mutation routes here.
Dot-files and anything below a dot-directory (for example `.env` or
`.git/config`) are never listed or served, also when reached through a symlink
inside the root; the publication root itself may live below a dot-directory.

## Read-only shell behavior

Read-only mode keeps inspection interactions: selecting and closing tabs,
creating an empty browser-local tab, reopening conversations, paging backward
through history, following live output, expanding directories, previewing
files, and safe downloads.

It removes or disables mutations: the composer, Stop and steer actions,
approvals, Goal editing, file creation/editing/rename/delete, workspace
selection, settings changes, terminal input, computer control, drag/drop, and
native reveal actions. New features must enforce this on the host and reflect
it in the UI.

## Conversation, Goal, and disk continuity

OIX owns the durable thread, current turn, native Goal, compaction, and rollout.
Closing a tab or browser does not stop it. Workstation opens history on the
newest page, paints only after it is positioned there, follows new output, and
loads older pages when the user scrolls upward.

Persist both the `--home` directory and the workspace on durable storage. A
sidecar restart should reconnect to the same thread, Goal, and files. The
public thread ID file can be updated atomically when an operator needs to
publish a different persisted thread. See [Goals](goals.md) for Goal creation
and lifecycle semantics.

For an ordinary thread with native wake sources, a sidecar shutdown first
fences fresh admission, allows an in-flight native steer/start and its durable
receipt to settle, then releases the sole wake owner. A command still held by
its external source is not acknowledged merely because it was peeked; a
schedule's next due time survives the restart and missed recurring occurrences
coalesce. The successor reconciles offered inputs with native thread history
before allowing later events to overtake them. An ambiguous native RPC remains
visible for operator reconciliation rather than being blindly duplicated.
This is input custody, not proof that a model answered, a Goal exists, or an
outbound channel reply was delivered. A maintenance operator must independently
verify those facts and avoid stopping an active turn or blocked tool.

## Verification checklist

1. Open the desktop build and verify conversation, Goal, Explorer, file editing,
   settings, and terminal behavior through Electron IPC.
2. Open an authenticated read-write browser host and repeat the same shared
   workflows through HTTP/SSE.
3. Start the host read-only, confirm the browser refuses a mismatched
   read-write URL, and verify direct mutation requests return `403`.
4. Reload and reconnect to a running turn; verify streaming resumes without
   creating another turn.
5. Open a long conversation and verify its first visible paint is at the newest
   message. Scroll upward repeatedly and verify the visible anchor is stable.
6. Open and close files and conversations, close every tab, and reopen the
   active conversation from the empty-tab surface.
7. For an anonymous read-only endpoint, verify unauthorized upstream requests, traversal, and
   unconfigured relay routes fail; verify the browser receives no relay token
   or absolute host path.
8. Restart the sidecar and confirm the same persisted thread, Goal, and files
   return.
9. For native wake sources, assert one owner, stable provider IDs, deduped
   restart recovery and ordered steer/idle-start on the saved thread; confirm
   a due schedule is retained and offline provider input remains unacknowledged.

## Design rules

- Do not create a second web shell or bespoke remote file browser.
- Do not hard-code localhost in renderer components; use `src/ipc.ts` URL and
  request helpers.
- Do not infer read-only mode from unavailable capabilities; use the explicit
  access setting.
- Do not rely on disabled UI to protect mutations.
- Do not add a scheduler or supervisor beside native OIX Goals.
- Keep workload-specific behavior out of Workstation components.
