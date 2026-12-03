<!-- release-notes-for: 0.2.276 -->
## What's new

- Improves bounded native turn and sub-agent listing, including parent relationships.
- Keeps Goal input retries and caller-policy repairs bound to the current thread and custody state.
- Improves durable outcome usage handling and saved-turn result reads.
- Adds an opt-in final-answer correction path after browser tool results.
- Preserves rejected browser-tool status after a completed tool call.
- Reports the current task's terminal state without adopting a stale saved turn.
- Verifies browser relay ownership before reusing a local process or port.

## Distribution

This release is built from the public repository using the checked-in official distribution profile.
The exact bundled coding runtime is recorded in `RELEASE-MANIFEST.json`.
Installers and update metadata are published only for the platforms explicitly
listed in the release. A platform awaiting signing or notarization remains on
its previous update feed until its verified package is published.
