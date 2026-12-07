# Test OIX changes locally

Workstation installs and launches the exact OIX release pinned by the app, while
the terminal selects its release independently through OIX's `current` link.
Both use OIX's official managed standalone package store and shared
`$INTERPRETER_HOME`. If OIX is missing from the terminal, Workstation also makes
its pinned release available as `interpreter` and `i`. The pinned release and
archive contract live in `scripts/download-oix.mjs`; normal builds do not depend
on a neighboring source checkout or the legacy `oix` gitlink.

The checked-out OIX source is an upstream product boundary. It is safe to read
or build it, but do not patch it as part of a Workstation change. If OIX itself
needs a change, make and review that change in its own repository and then bump
Workstation's release pin after it ships.

## 1. Verify the pinned public runtime

From the Workstation app root:

```bash
pnpm run download:oix -- --current-platform
resources/oix/"$(node -p 'process.platform + "-" + process.arch')"/bin/interpreter --version
pnpm run test:interpreter:smoke
```

The smoke test exercises the same `interpreter app-server` entrypoint the
Electron app launches.

### Runtime provenance and `--verify`

`RUNTIME_PIN` in `scripts/download-oix.mjs` is the single source of truth for
the bundled runtime: the release tag and the sha256 of each target's
`open-interpreter-package-<target>.tar.gz`. The downloader refuses an archive
whose digest differs from the committed pin, whatever the release's own
`codex-package_SHA256SUMS` says (that manifest must agree as well). A pin bump
changes that block only, with the digests copied from the new release's
published manifest.

After a verified extraction into fresh staging under `resources/oix/.tmp/`,
the downloader writes `resources/oix/<platform>/oix-provenance.json` (version,
platform, target, archive name, verified archive sha256, and the sha256 of
every installed file) and then swaps the staged directory in. A platform
directory counts as current only when its own record matches the pin and every
file on disk hashes to the recorded digest. Anything else (no record, an older
version, a tampered or missing file, extra files) is discarded and fetched
again; it is never patched in place. `resources/oix/VERSION` is a derived
summary written after a successful run and removed after a failed one; nothing
trusts it.

Read back what is installed, without network, against the committed pin:

```bash
pnpm run download:oix -- --verify                     # every platform present
pnpm run download:oix -- --verify --current-platform  # this host only
```

It prints each platform's version, archive digest and `bin/` digests and exits
non-zero on any mismatch or when no platform directory is present. The record
describes the downloaded bytes: binaries re-signed during macOS packaging no
longer match it, and a host whose runtime was replaced in place reports stale
(running the downloader there restores the pinned bytes).

`--allow-unpinned` with an explicit version tag downloads a release that has no
committed digests, for local experiments only; its record is marked
`"pinned": false` and `--verify` reports it as not current.

## 2. Build a local OIX checkout without modifying it

Point `OIX_CHECKOUT` at an Open Interpreter checkout. The commands below only
build and read it.

```bash
OIX_CHECKOUT=/absolute/path/to/openinterpreter
cd "$OIX_CHECKOUT/codex-rs"
env CARGO_INCREMENTAL=0 cargo test -p codex-app-server
env CARGO_INCREMENTAL=0 cargo build -p codex-cli --bin codex
```

Adjust the test package or filter for the contract being changed. Provider,
model, harness, thread, steering, approval, and history changes should be
covered at the app-server boundary.

## 3. Select the locally built executable

First download the pinned package so its `codex-path`, `codex-resources`, helper
binaries, and metadata are present. Then use the explicit development override
to select the local build. The resolver verifies that the executable identifies
as Interpreter and exposes `app-server --listen`; a random executable named
`interpreter` is rejected.

```bash
cd /absolute/path/to/workstation/app
pnpm run download:oix -- --current-platform

OIX_CHECKOUT=/absolute/path/to/openinterpreter
export INTERPRETER_OIX_PATH="$OIX_CHECKOUT/codex-rs/target/debug/codex"
```

On Windows, point `INTERPRETER_OIX_PATH` at the built `.exe`. This override is
for development only and must not be persisted in product configuration.

## 4. Test Workstation against the local build

```bash
pnpm run test:interpreter:smoke
resources/oix/"$(node -p 'process.platform + "-" + process.arch')"/bin/interpreter app-server --help
pnpm run test:unit
```

For manual desktop testing, keep `INTERPRETER_OIX_PATH` exported and run:

```bash
pnpm dev
```

To return to normal resolution, unset the development override. Workstation
will install and launch its pinned OIX release. It will only select that release
for the terminal when no terminal OIX exists or when the terminal selector is
still owned by Workstation:

```bash
unset INTERPRETER_OIX_PATH
```

## 5. Ship an OIX release bump

After the OIX change is published:

1. Update `RUNTIME_PIN` in `scripts/download-oix.mjs`: the version and all six
   archive digests, copied from the release's `codex-package_SHA256SUMS`.
2. Regenerate the app-server schemas with the downloaded unified runtime.
3. Run the packaging, contract, integration, and Electron smoke tests.
4. Commit the generated protocol changes and the release pin together.

Do not move the legacy `oix` gitlink as a substitute for updating the runtime
release pin. Workstation's production boundary is the downloaded, checksummed
package.
