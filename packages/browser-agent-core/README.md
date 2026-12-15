# Browser agent core

This workspace package owns browser-local model selection and acquisition, Pi
inference, tool execution, transcript storage, and the Workstation app-server
adapter. A browser application composes the backend into the shared UI. The
desktop renderer and root production dependencies do not import this package.

`BrowserLocalProjectBackend` exposes catalogue provider/model list requests
through the canonical app-server methods before a Pi session exists. The host
passes its `downloadModel` capability to the normal onboarding review; that
idempotent operation verifies cached assets or downloads them with progress.
After a profile is chosen, `openSession(modelId)` verifies the assets, persists
the project selection, and opens the Pi-backed thread. It does not provide an
application-specific picker or a second chat protocol.

With no descriptors supplied, the catalogue registers one public, immutable
revision- and SHA-256-pinned Qwen3 GGUF model. The weights remain external until
explicit acquisition. Verified GGUF files already in wllama's OPFS cache remain
usable. A new external GGUF download is unavailable until a trusted,
catalogue-ID-only host service can validate each redirect before requesting
its target. Browser Fetch never automatically follows model redirects; a
same-origin asset may download without redirects. Web Locks serialize tabs,
and wllama streams accepted bytes into OPFS. Browser hosts must supply the
cross-origin isolation headers required by the multithread WASM engine. A
missing storage or lock capability is an explicit error.

An embedding host may opt into `BrowserModelAuthenticatedSource` when it serves
a registered pinned GGUF through an authenticated route on the browser's own
origin. Its `endpoint(modelId, assetKey)` receives only the catalogue's
registered ID and asset path, never a caller URL, and must return a root-relative
route or a URL on that same origin. The host must authorize every request,
serve only the registered pinned bytes, and never redirect or anonymously
expose the route. The core resolves the endpoint only after checking the
verified cache, sends credentials only to that same-origin route, refuses
redirects, and streams and verifies the declared length and SHA-256 before
using the file. The external pinned URL remains the cache identity. Without
this opt-in, uncached external models stay unavailable; direct same-origin
assets and other external fetches still omit credentials. This transport does
not supply viewer authentication or a host-side resolver by itself.

## Local acceleration

Pass `acceleration` and `onInference` in the backend's session options or
directly to `BrowserLocalModelCatalog.openSession`. The default, `auto`,
tries hardware WebGPU in the inference worker. It requires a recognized
non-fallback adapter, a device on that adapter, and a positive native layer
offload count. If these cannot be established or the model exceeds device
limits at load, the worker is closed and the **same verified Blob** is
loaded on CPU. `cpu` skips WebGPU; `gpu-required` rejects instead of falling
back. Both paths use the bundled WASM, never the library's CDN compatibility
bundle or a hosted inference service. Browsers unable to run the bundled
WASM must report local inference unavailable.

Use the events, not the requested preference, to label the session:

- `ready`: show `backend` and `fallback` (for example, “CPU · GPU unavailable”).
  `loadMs` starts after asset verification and includes an unsuccessful GPU
  attempt, if any. Layer counts are zero on CPU.
- `generation`: one sample per model call, not per multi-step tool turn.
  `firstTokenMs` measures time to first nonempty text from the start of that
  call. `tokensPerSecond` is the native predicted-token rate, not a count
  of streaming callbacks. Missing measurements are null.
- `lost`: stop showing the session as usable. Reopen explicitly; a lost
  device never causes a prompt or tool call to be replayed on CPU.

For a hardware comparison, use one secure, cross-origin isolated browser
and a verified pre-cached model. Run the same fixed prompt with identical
context, no tools and fresh in-memory transcripts, first with `cpu` and then
with `gpu-required`. Dispose each session before opening the next. Retain
the model digest, both ready/generation events, completed answers and parity
result. A failed turn, missing timings, lost device, or shader-only test is
not a valid comparison. Time simulation separately from model inference.

## Experimental chained FunctionGemma

This is off by default. A trusted host with an already-cached, pinned and
compatible FunctionGemma GGUF can register its descriptor and give
`BrowserLocalProjectBackend` the session option
`runtimeSelection: { kind: 'chained-functiongemma', modelId, graph }`.
Only explicitly opening that exact model ID activates the chain, and model
review/open verifies the local cache without downloading. There are no bundled
FunctionGemma weights or default catalogue entries. Other model IDs are unchanged.

The host supplies deterministic code tools with schemas and text results.
The graph names the starting tools in `entry` and up to six registered tools
in `nodes`. Each node has a `tool` and a `next` list. Lists have at most three
choices, edges only point forward in the node list, and an empty `next` ends
the turn. The selector sees only the current choices. It must return exactly
one matching schema-valid tool call. Pi dispatches it and journals the
call and result through the normal app-server session. A successful terminal
tool's bounded text becomes the final without a second prose model. A failed,
unpaired or oversized result does not advance the graph. The strict
presentation validator may still be used; opt-in final-only model correction
is incompatible with this deterministic final path.

Tests use a synthetic selector with the actual Pi session and normal app-server
to test tool execution, cancellation and reopen without replay. Their timings
are not model benchmarks. Real FunctionGemma GGUF template compatibility,
latency and throughput require a separately verified run with approved local
weights and a successful completed turn.

## Repository coupling

This package currently relies on source modules in this repository, so it must
be consumed with the matching Workstation revision rather than installed as an
independently versioned package. Its production imports are:

- `src/lib/codex/api-types` (request bodies)
- `src/lib/codex/event-mapper` (SSE event types only)
- `src/lib/codex/protocol` (request and notification types only)
- `server/handlers/codex-generated-types/index` (thread/model result types)
- `server/handlers/codex-generated-types/serde_json/JsonValue` (JSON result type)

The package uses Pi's normal `Agent` and browser-supplied `StreamFn`. Optional
telemetry is not configured by the package.
The browser session bounds only the model input through Pi's `transformContext`:
it retains the complete durable transcript for history and presentation
validation, but includes only contiguous recent user-turn groups with every
dependent assistant tool call and result. It never splits the newest group or
silently drops the system prompt or tool declarations. The conservative
UTF-8-byte budget reserves output tokens and template overhead against the
model's declared context window (8192 for the pinned Qwen3 descriptor); if
even the newest dependency group cannot fit, the turn fails with the fixed
`browserContextOverflow` category. This bound is not a tokenizer measurement
of an arbitrary GGUF template: real-model context-headroom validation remains
necessary for each model/template before claiming its exact capacity.
An optional `presentationValidator` can hold every assistant delta and tool or
assistant item until a complete turn has been validated and its transcript
transaction has terminated successfully and read back with an identical digest.
It requires an explicitly durable transcript store and a cross-tab lock; the
memory store is never eligible. The exclusive lock spans inference, validation,
storage, and notification publication. The gated session does not expose its
mutable Pi agent; callers use the app-server request and subscription surface.
Reload revalidates complete turns, while provisional journals remain incomplete
and hidden. With no validator the original presentation behavior is unchanged.
An independently opt-in `presentationCorrection: { enabled: true }` on a gated
session permits one final-only model pass after a validator rejects with exactly
one of the fixed non-content reasons `unit-claim`, `numeric-claim`, or `format`.
Only a durably read-back successful final tool result is eligible. The isolated
pass supplies the last verified tool result and a fixed category instruction,
but no rejected text, tools or synthetic user message. Any attempted tool call,
second rejection, context/output limit, cancellation or uncertain storage
fails closed; the final answer remains hidden until revalidation and terminal
CAS readback. The option is off by default, and hosts must explicitly map their
domain validation failures to a fixed category rather than passing arbitrary
reason prose. This is not a general autonomous retry or a relaxation of the
validator; the embedding host still owns domain rules.
The same bounded durable transcript privately audits the original rejected
final, fixed category, corrected final identity and UTC time, plus any second
rejection reason. Neither history, the next model input nor validator candidates
include that audit; the embedding host must protect its persistent store.
This protects an application's presentation paths from its own unverified
output; it is not a defense against hostile JavaScript running in the same realm.
Only exact IndexedDB store instances carry the durable capability; subclasses
cannot opt in by inheriting its constructor.
The package-local `protocolWire` contains only the emitted app-server method
strings and their SSE projection. Tests compare every emitted notification to
the canonical mapper; no root application code is imported at runtime. The
generated protocol and request types above are type-only imports, removed from
the browser bundle.
