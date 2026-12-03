# Dependency licensing

Interpreter Workstation's own source is Apache-2.0. Third-party packages,
submodules, downloaded runtimes, models, and optional document engines retain
their own licenses. A source license is not a substitute for reviewing the
contents of a packaged desktop binary.

Before publishing a release:

1. Generate the production dependency inventory from the frozen lockfile.
2. Run `pnpm run release:licenses:check` against that exact inventory. This
   fails on an unreviewed unknown, GPL-containing, or LGPL package.
3. Verify the packaged app contains its `licenses/` resource directory.
4. Review model-weight, codec, downloaded native-runtime, and optional integration
   obligations for every target platform.
5. Archive the exact source and lockfile corresponding to the shipped binary.

The main CI workflow runs `pnpm run release:licenses` from the frozen
installation and uploads `production-license-inventory.json`. Treat that
artifact as review input. CI then checks it against
`licenses/release-policy.json`. This is not a substitute for reviewing every
packaged-binary input:
downloaded runtimes, native libraries, submodules, models, and optional
integrations keep their own notices and may not appear in the pnpm inventory.

Known items requiring explicit release review:

- The current WhatsApp implementation aliases the Baileys API to
  `@oxidezap/baileyrs@0.0.32` (MIT), which uses
  `whatsapp-rust-bridge@0.6.0-alpha.42` (MIT). Its Signal-protocol code comes
  from the MIT-licensed `oxidezap/whatsapp-rust` implementation; it is not the
  GPL `@whiskeysockets/libsignal-node` package used by older Baileys releases.
  Preserve the npm and upstream Rust notices and audit the shipped native/WASM
  artifacts at every bridge update, because the pnpm inventory does not inspect
  licenses embedded inside prebuilt binaries.
  As of the October 2026 channel review, upstream documents
  `@whiskeysockets/baileys` as its stable installation path and publishes
  6.7.24 alongside 7.0.0 release candidates. We retain the reviewed bridge
  and its lockfile/compatibility patch for this change: switching to the
  upstream 6.x Signal dependency or a breaking 7.x candidate requires a
  separate binary-license, credential-migration, and real-session test.
- Platform packages matching `@img/sharp-libvips-*` appear in two reviewed
  places: optional 1.3.3 packages in pnpm's conservative app inventory and a
  platform-specific 1.2.4 package in the generated browser-relay runtime. Both
  are LGPL-3.0-or-later. Every app packages exact-version upstream component
  notices, LGPL/GPL text, and corresponding-source links. Release checks inspect
  both dependency trees and fail if another LGPL package or version appears
  without review. Shared libraries remain dynamically loaded and replaceable
  outside ASAR.
- `buffers@0.1.1` omits license metadata in its npm tarball. The release policy
  resolves it to MIT using Debian's reviewed source record and upstream commit,
  and the complete MIT notice is packaged. Any additional `Unknown` entry fails
  CI.
- JSZip is used under its MIT option, with its selected notice packaged. The
  retained shadcn UI CSS variants carry their MIT attribution in the same
  notice file. CI fails if the production package license policy drifts.
- The browser extension and computer-use submodules carry independent MIT
  licenses and preserved upstream histories.

Current production audit notes (2026-08-05):

- `pnpm audit --prod` reports zero critical or high-severity findings.
- A moderate `file-type@16.5.4` advisory remains under nut.js/Jimp. The fixed
  `file-type` release is a breaking ESM/API upgrade that cannot be forced into
  this dependency chain safely. Keep untrusted file-type detection away from
  the main process and replace or upgrade this chain before a hardened binary
  release.
- The lockfile forces Hono 4.12.34 or newer within the current 4.x line to close
  the CORS preflight ReDoS advisory inherited through the MCP SDK.
- A low resource-consumption advisory remains in `@ai-sdk/provider-utils`.
  The current compatible 3.x line has no registry-recognized patched release.
  Recheck this at every lockfile update.

Audit exception (added 2026-11-17):

- `GHSA-fc5q-39xc-vjpf` (picomatch, regular-expression denial of service
  through repeated extglob patterns, affects every release up to 4.0.7) is
  listed in `pnpm.auditConfig.ignoreGhsas` of the root package and of
  `shadcn-preset/preset-app`, which is audited separately and reaches
  picomatch only through its lint tooling. No patched release exists, so the
  advisory cannot be cleared by an upgrade. The flaw needs an
  attacker-controlled glob pattern; the application's only direct use is the
  file watcher's fixed ignore list, and the other dependents are build and
  test tooling.
- Remove the entry and raise the `picomatch` override as soon as a patched
  release is published. Check the registry at every release; review on
  2026-12-01 and every two weeks after that while it remains.

Audit exception (added 2026-12-02):

- `GHSA-25mm-r35j-6hgm` (tar `>=7.5.22 <8.0.0`: synchronous stream
  extraction, `x({ sync: true })` without `file` or a direct `UnpackSync`,
  never ends after a failing entry) is listed in
  `pnpm.auditConfig.ignoreGhsas` of the root package. The only fix is tar 8,
  which removes Node.js streams and the `sync` option; the dependents
  (node-gyp, app-builder-lib, onnxruntime-node's install script,
  `@openai/agents-core`) still require tar 7 and pipe Node.js streams into
  it, so an override to tar 8 would break native rebuilds and packaging.
- No dependent reaches the affected path: node-gyp and app-builder-lib use
  the async `extract`/`create` on Node.js headers, Electron downloads and the
  packaged app; onnxruntime-node's install script is not run
  (`ignoredBuiltDependencies`) and uses async `t`; `@openai/agents-core`
  only encodes `Header`/`Pax`. The application source does not import tar.
- Remove the entry when node-gyp, app-builder-lib and the other dependents
  move to tar 8, or when a fixed 7.x release appears. Review with the
  picomatch entry.

Audit exception (added 2026-12-02, tar extraction advisories):

- `GHSA-98v3-7xjr-fg83`, `GHSA-3wwj-8j6r-q339`, `GHSA-4pf9-5fpx-xmr6`,
  `GHSA-6wwr-g865-f46r`, `GHSA-gvrf-jx37-rjv5`, `GHSA-hqgx-p3r3-2cfg`,
  `GHSA-jmj2-9c5q-vw73` and `GHSA-mhqm-9wj8-w7r4` (tar 7 symlink
  containment escapes and an extraction deadlock in async `tar.x`) are
  listed in `pnpm.auditConfig.ignoreGhsas` of the root package. Like
  `GHSA-25mm-r35j-6hgm`, they are fixed only in tar 8, which the dependents
  cannot use yet.
- Every dependent that extracts with tar reads only archives from a fixed
  upstream origin whose contents the build already trusts to compile or to
  run, so an escape during extraction gives nothing beyond what the archive
  already has:
  - node-gyp, run by `@electron/rebuild` and by package build scripts,
    extracts the Node.js or Electron header tarball from nodejs.org or
    electronjs.org/headers (no `dist-url` or `--tarball` override is set).
    Those headers are compiled into the native modules.
  - app-builder-lib extracts electron-builder toolsets (7-Zip, AppImage,
    NSIS, wine and others) from the electron-builder-binaries GitHub
    releases, checked against checksums pinned in app-builder-lib (no
    mirror, custom binary or `electronDownload` override is configured).
    Those tools are executed during packaging. Its `tar.create` packs only
    our own build output.
  - onnxruntime-node's install script is the only one that reads tar, and
    it never runs: the package is in `ignoredBuiltDependencies`, so pnpm
    skips it in CI and local installs, and packaging uses
    `npmRebuild: false`.
  - `@openai/agents-core` only encodes `Header` and `Pax` blocks; it never
    extracts.
- The application source does not import tar and never extracts a tar
  archive from user-supplied or network input.
- The same reasoning covers tar 7 advisories about parsing malicious
  archives (PAX and GNU header handling, NUL truncation, size validation,
  zstd detection, path-reservation exhaustion), published on 2026-12-02
  and fixed only in tar 8: `GHSA-ph3c-p786-j4rp`, `GHSA-72fp-85cc-g945`,
  `GHSA-7c32-79xj-j3jp`, `GHSA-ffhw-4r4q-5cwv`, `GHSA-mpg7-vg3p-wc3m`,
  `GHSA-qv2w-fc3h-pm27`, `GHSA-rgjp-p5j7-w36x` and `GHSA-wpwg-r92p-fjjh`.
  Every archive the dependents read comes from the trusted origins above.
  A later tar 7 advisory of the same kind may be added on the same grounds
  after the consumer list above is checked again; any advisory that a
  trusted archive could not trigger alone, or any new consumer, needs its
  own review.
- Added 2026-12-03 under the rule above, after re-checking the consumer
  list (lockfile unchanged since the original exception):
  `GHSA-9hmx-4f52-v64x` (decompression buffered without backpressure;
  zero-size entries queue without bound) and `GHSA-xm6h-2993-3ch9`
  (quadratic memory in path reservations via deep symlink linkpaths). Both
  are resource exhaustion on a malicious archive, fixed only in tar 8; the
  dependents read only the trusted-origin archives listed above.
- Remove these entries together with `GHSA-25mm-r35j-6hgm` when node-gyp,
  app-builder-lib and the other dependents move to tar 8. Review with the
  picomatch entry.
- These, the picomatch entry and `GHSA-25mm-r35j-6hgm` are the only ignored
  advisories. Every other finding at high or above still fails CI.

This file records engineering findings, not legal advice. Enterprise release
owners should make and document the final distribution decision.
