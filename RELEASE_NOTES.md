<!-- release-notes-for: 0.2.273 -->
## What's new

- Scopes cold caller binding and operator preflight checks to the target thread's native custody instead of unrelated work.
- Retains target-queue refusal and rollback behavior when a native resume is denied.
- Updates the minimatch dependency to 11.0.10.

## Distribution

This release is built from the public repository using the checked-in official distribution profile.
The exact bundled coding runtime is recorded in `RELEASE-MANIFEST.json`.
Installers and update metadata are published only for the platforms explicitly
listed in the release. A platform awaiting signing or notarization remains on
its previous update feed until its verified package is published.
