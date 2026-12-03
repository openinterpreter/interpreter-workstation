<!-- release-notes-for: 0.2.275 -->
## What's new

- Adds guarded caller-policy observation for compatible coding runtimes.
- Keeps native caller-policy results scoped to the requesting thread and declines stale responses.

## Distribution

This release is built from the public repository using the checked-in official distribution profile.
The exact bundled coding runtime is recorded in `RELEASE-MANIFEST.json`.
Installers and update metadata are published only for the platforms explicitly
listed in the release. A platform awaiting signing or notarization remains on
its previous update feed until its verified package is published.
