<!-- release-notes-for: 0.2.280 -->
## What's new

- Cuts the installed desktop application footprint by over 50% by eliminating duplicated OIX runtime binaries inside `app.asar`, deduplicating the POSIX `oix/bin/i` CLI alias, stripping bundled source maps and TypeScript declarations, and pruning foreign-platform native ONNX binaries.
- Adds `gpt-6.3-astra` target support and enrolled peer thread-model routing.
- Prefers cached ChatGPT account state before forcing an OAuth token refresh.
- Restores suspended member access flows, bounds OIDC response handling, and scopes authorized Goal read diagnostics to a single connection.

## Distribution

This release is built from the public repository using the checked-in official distribution profile.
The exact bundled coding runtime is recorded in `RELEASE-MANIFEST.json`.
Installers and update metadata are published only for the platforms explicitly
listed in the release. A platform awaiting signing or notarization remains on
its previous update feed until its verified package is published.
