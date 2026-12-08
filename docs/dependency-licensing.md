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

Audit exception (tar, revised 2026-12-08):

- The root `pnpm.overrides` sets `"tar@<8.0.2": "8.1.3"`, so
  app-builder-lib, `@openai/agents-core` and onnxruntime-node resolve the
  patched tar 8. The scoped override `"node-gyp>tar": "7.5.24"` keeps
  node-gyp, and only node-gyp, on the newest tar 7 release. tar 8 is a new
  API without Node.js streams: node-gyp downloads the header tarball and
  pipes it into `tar.extract({ strip, cwd, filter, onwarn })`
  (`node-gyp/lib/install.js:234` in node-gyp 12.4.0). With tar 8 that call
  returns a rejected promise ("extract needs input or file") instead of a
  writable stream, so a header download on a clean cache fails. The latest
  node-gyp release, 13.1.0, still depends on tar 7.
- These tar 7 advisories are listed in `pnpm.auditConfig.ignoreGhsas` of
  the root package, and each is reported only for tar 7.5.24 under
  node-gyp: `GHSA-25mm-r35j-6hgm`, `GHSA-98v3-7xjr-fg83`,
  `GHSA-3wwj-8j6r-q339`, `GHSA-4pf9-5fpx-xmr6`, `GHSA-6wwr-g865-f46r`,
  `GHSA-gvrf-jx37-rjv5`, `GHSA-hqgx-p3r3-2cfg`, `GHSA-jmj2-9c5q-vw73`,
  `GHSA-mhqm-9wj8-w7r4`, `GHSA-72fp-85cc-g945`, `GHSA-7c32-79xj-j3jp`,
  `GHSA-ffhw-4r4q-5cwv`, `GHSA-mpg7-vg3p-wc3m`, `GHSA-qv2w-fc3h-pm27`,
  `GHSA-rgjp-p5j7-w36x`, `GHSA-wpwg-r92p-fjjh`, `GHSA-9hmx-4f52-v64x`,
  `GHSA-xm6h-2993-3ch9` and `GHSA-9239-v992-p74f`. They cover symlink
  containment escapes, malicious-header parsing and resource exhaustion
  while extracting, and are fixed only in tar 8 (`GHSA-7c32-79xj-j3jp` in
  8.0.2). `GHSA-ph3c-p786-j4rp` is fixed in 7.5.24 and is no longer ignored.
- Added 2026-12-08: `GHSA-5qxq-cgm8-6j7r` and `GHSA-343g-5v7x-x325`. Both
  report that tar's asynchronous extract does not bound the depth of a
  link target (`linkpath`), so a small crafted archive makes path
  reservation do quadratic work until the process runs out of memory. They
  are availability issues, not file writes. Every tar below 8.0.0 is
  affected and no patched tar 7 release exists. tar 8 cannot be used by
  node-gyp, for the reason above. Patching node-gyp to the tar 8 API would
  be a larger change to maintain than the risk on this path. The scope is
  the same single path: tar 7.5.24 under node-gyp, at build time, where it
  extracts only the header tarball node-gyp itself downloads. Every other
  tar user in the lockfile resolves tar 8.
- The single path is node-gyp > tar 7.5.24, at build time only. node-gyp
  runs when `@electron/rebuild` rebuilds native modules (the local
  `postinstall`; CI sets `CI` and skips it, and packaging uses
  `npmRebuild: false`). It extracts only the Node.js or Electron header
  tarball, fetched over HTTPS from nodejs.org or electronjs.org/headers (no
  `dist-url` or `--tarball` override is configured), and those headers are
  compiled into the native modules anyway. node-gyp hashes the tarball as
  it streams (`lib/install.js:229`) and compares the hash with
  `SHASUMS256.txt` from the same release (`lib/install.js:272-276`). The
  check runs after extraction and uses the same origin, so it catches
  corruption, not a compromised origin. The Windows CI and release jobs use
  a separately installed global node-gyp, which this override does not
  change.
- onnxruntime-node now resolves tar 8. Its install script (`res.pipe(tar.t(...))`
  in `script/install.js`) does not work with tar 8, but it never runs:
  the package is in `ignoredBuiltDependencies` and not in
  `onlyBuiltDependencies`, so pnpm skips it. Keep it that way while tar 8 is
  forced. app-builder-lib (`create` with `file`, `extract` with `file`) and
  `@openai/agents-core` (`Header` and `Pax` encoding) were checked against
  tar 8.1.3. The application source does not import tar.
- Remove the scoped override and these ignored advisories, including the
  two added on 2026-12-08, when a node-gyp release depends on tar >= 8.0.2.
  Review with the picomatch entry.
- These and the picomatch entry are the only ignored advisories. Every
  other finding at high or above still fails CI.

This file records engineering findings, not legal advice. Enterprise release
owners should make and document the final distribution decision.
