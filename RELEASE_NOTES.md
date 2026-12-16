<!-- release-notes-for: 0.2.281 -->

## What's new

- Adds clickable inline Interface cards in chat that launch Fullscreen Artifact mode with a draggable floating chat pill, full-bleed framing for single Interface tabs, a subtle top-right `+` new tab button, and live Light/Dark Interface theme synchronization.
- Replaces third-party Sentry SDKs and unused packages with a zero-dependency, opt-in first-party HTTP error and crash reporting client and strips redundant build-time binaries from the runtime bundle.
- Fixes Settings left-sidebar navigation and Back to chat, live model catalog freshness and Anthropic/mid-chat provider switching, faster turn startup, instant follow-up streaming and message queueing, dedicated Computer Use onboarding with inline Permissions settings, accurate connected Chrome extension profile counts, Plugins bulk selection, portaled workspace menus, and removes paid-account and sign-in gating from Interpreter Overlay.
- Cuts the installed desktop application footprint by eliminating duplicated OIX runtime binaries inside `app.asar`, deduplicating the POSIX `oix/bin/i` CLI alias, stripping bundled source maps and TypeScript declarations, and pruning foreign-platform native ONNX binaries.
- Adds a version-diff What's New modal backed by `shared/changelog.json`, enables `Help → Leave Feedback…` and `Help → What's New…` across Advanced and Simple modes on macOS and Windows, and suppresses What's New on first install.
- Fixes Windows titlebar and right-panel tab clearance, smooths live command streaming into a single collapsed `Worked for` summary, improves foreground and background Chrome tab automation (`tab_ref`), hides raw extension profile IDs, integrates Windows Sandbox and Overlay permissions into onboarding, and fixes macOS Accessibility/Screen Recording diagnostics.
- Adds `gpt-6.3-astra` target support, enrolled peer thread-model routing, and prefers cached ChatGPT account state before forcing an OAuth token refresh.
- Restores suspended member access flows, bounds OIDC response handling, and scopes authorized Goal read diagnostics to a single connection.

## Distribution

This release is built from the public repository using the checked-in official distribution profile.
The exact bundled coding runtime is recorded in `RELEASE-MANIFEST.json`.
Installers and update metadata are published only for the platforms explicitly
listed in the release. A platform awaiting signing or notarization remains on
its previous update feed until its verified package is published.
