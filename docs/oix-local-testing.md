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

The downloader fetches and extracts into fresh per-run staging under
`resources/oix/.tmp/`, writes `oix-provenance.json` there (version, platform,
target, archive name, verified archive sha256, the list of executables, and
the sha256 of every installed file), checks the staged tree against it, and
only then swaps it in: the previous `resources/oix/<platform>/` is renamed to
`<platform>.previous-<time>-<pid>` beside it (outside staging, never touched by
staging cleanup), the staged directory is renamed into place and verified, and
only then is the previous copy removed. Renames retry briefly on Windows when
a file is transiently held. A failed download or digest check leaves the
previous directory exactly as it was (and still not current); a failed
promotion restores it; if the restore also fails, the previous copy stays
under its `.previous-` name and the run fails naming that path. The next run,
under the lock and before any cleanup, restores the newest previous copy when
the target is absent, and removes previous copies only once the target
verifies as current. `--verify` reports any leftover previous copy and fails.

A platform directory counts as current only when its own record matches the pin, every file hashes
to the recorded digest, and every recorded executable is still executable.
Anything else (no record, an older version, a tampered, missing or extra file,
a lost executable bit) is replaced, never patched in place.
`resources/oix/VERSION` is a derived summary written after a successful run
and removed after a failed one; nothing trusts it.

A lock file (`resources/oix/.download-oix.lock`: pid, host, start time, run
id) keeps runs from overlapping, and it fails closed: if the lock exists, the
run does not proceed and exits non-zero naming the lock and its holder. It is
never taken over automatically, even when its pid looks dead. The lock is
released when a run ends, also on failure and (best effort) on SIGINT or
SIGTERM; only a hard kill leaves it behind. Then confirm no `download-oix` run
is active for this checkout and delete the file, or rerun with `--break-lock`,
which removes it deliberately and logs a warning. Correctness comes before
convenience here: automatic takeover could let two runs replace the same
directories, while CI and host prepare always start from a fresh tree and
never meet a leftover lock. Each run stages under its own
`resources/oix/.tmp/<run-id>/`, deletes only its own staging, and writes or
deletes `VERSION` only right after confirming it still holds the lock; a run
that finds its lock broken stops without touching anything shared. Staging
left by dead runs is cleared only by the lock holder, after any previous copy
is reconciled. `--verify` ignores the lock but reports it.

The script writes only to its own checkout's `resources/oix`. It refuses to
modify, and does not compare with the pin, a host-managed tree: an installed
fleet release (a parent folder named `workstation-release-*` that contains
`.blue-workstation-revision`), or a runtime replaced by hand (a
`SOURCE-BUILT-RUNTIME.txt` note in `resources/oix` or under any of its platform
directories). This covers `download:oix`, `ensure:codex-generated-types` and
therefore `typecheck`. Trees that Blue builds before using them are not
host-managed and run the downloader as before: host-prepare's staging copy
(`.workstation-stage-<rev>.XXXX/extracted/workstation`, revision marker only)
and the starter-kit `--source-archive` install (`<root>/workstation` with the
revision and archive markers).

Read back what is installed, without network or writes, against the
committed pin:

```bash
pnpm run download:oix -- --verify                     # every platform present
pnpm run download:oix -- --verify --current-platform  # this host only
node scripts/download-oix.mjs --verify --oix-dir <dir> # any other tree, read only
```

It prints each platform's version, target, archive digest and executable
digests, plus the generated-types state below. Exit 0: everything matches.
Exit 1: a mismatch, or no platform directory present. Exit 3: not comparable,
for a host-managed tree ("host-managed runtime: not compared with the pin") or
packaged output (a tree that is itself a platform directory, as electron-builder
copies it into the app).

Which digest is which: the record's executable digests are those of the bytes
extracted from the pinned archive, before packaging. On macOS (and for signed
Windows builds) packaging re-signs the binaries, which changes their bytes, so
the signed app is never compared with these digests; `--verify` reports it as
"signed output: not comparable to archive digests", and a signed app is
checked with its code signature (`codesign --verify`, Authenticode). Packaging
checks provenance before signing: `build:dist` (used by every `package:*`
script) runs `download:oix -- --current-platform` before `electron-builder`.

The generated app-server protocol types (`server/handlers/codex-generated-types/`)
are Git-ignored and never committed. What is committed is the input: the pin
and its digests. `pnpm run ensure:codex-generated-types` (the first step of
`pnpm typecheck`) and the downloader generate them only from the current
platform's interpreter once it passes provenance, and hash that executable
again immediately before running it. The fingerprint (`.runtime-binary.sha256`)
records the pinned version, that executable's verified sha256 and a digest over
the output tree; cached outputs are reused only when all three still match. A
stale or placeholder executable is re-fetched through the downloader or the
step refuses. CI regenerates the tree from the verified executable and
typechecks against it. `--verify` prints the generated-types state (version,
generator sha256, outputs sha256) and fails if the outputs were generated by
anything but the verified pinned executable. The typecheck path hashes only
the recorded executables and package metadata; `--verify` and the downloader
check the whole tree.

`--allow-unpinned` with an explicit version tag downloads a release that has no
committed digests. It is local-only: refused when `CI` is set. Its record is
marked `"pinned": false` and `--verify` reports it as not current.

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
2. Run `pnpm run download:oix -- --current-platform`; it regenerates the
   app-server protocol types from the verified runtime. Update any
   Workstation code the protocol change requires.
3. Run the packaging, contract, integration, and Electron smoke tests.
4. Commit the pin together with those code changes. The generated protocol
   tree is Git-ignored and is not committed; CI regenerates it.

Do not move the legacy `oix` gitlink as a substitute for updating the runtime
release pin. Workstation's production boundary is the downloaded, checksummed
package.
