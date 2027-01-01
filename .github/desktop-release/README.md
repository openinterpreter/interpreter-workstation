# Desktop release preparation

[Desktop release](../workflows/desktop-release.yml) builds unsigned candidates and produces a plan. A green run means the plan is ready. It cannot sign, deploy, change a feed or open a website PR. There is no activation switch, cloud login, signing credential or write permission. Only JSON inventories and the plan are retained as run artifacts.

## Requesting a build

1. Land the intended app, product profile, pinned runtime and submodule updates on protected `main` first.
2. The designated release account opens a same-repository PR changing only `package.json`'s `publicVersion` and `RELEASE_NOTES.md`. Use a new 0.2 patch above 285 and the existing notes marker and “What's new” heading.
3. The same account squash-merges the PR. Only the first push run on the current main tip is eligible. A package edit without a version change requests no build.

The gate checks the repository and owner IDs, originating branch, sender, PR author and merger, source diff and version. The matrix uses the pushed commit on Windows x64, both Mac architectures and Linux x64. A missing file, empty installer or mixed run prevents a complete plan.

## Connecting production later

The plan describes dependencies, object names, public URLs and a website change request. Before activation, protect the workflow and its dependencies from unauthorized changes. Restrict each deployment identity to its own protected job and trusted workflow revision. Keep application code, install hooks and PR code out of jobs with signing or publishing access. Provide immutable, private transfer of inputs bound to the commit and run. The unsigned inventories alone cannot authorize signing.

| Job | Required result |
| --- | --- |
| sign-windows | Sign the app and helpers before creating NSIS, then sign and timestamp the installer. Verify Authenticode. |
| sign-macos | Sign the app inside out, notarize and staple, then package and verify both architectures including the updater ZIPs. |
| sign-linux | Check AppImage and DEB and sign the final checksums under the approved distribution policy. |
| files | Use final verified outputs and **new** digests. Create versioned objects only, with a create-only precondition. Stop on any collision. |
| public-readback | Fetch all seven files at their public URLs with no credentials or redirects. Compare size, SHA-256 and SHA-512 with the final inventory before generating any list. |
| website-pr | Open a separate website PR for the verified downloads. Keep deployment under the website's own policy. |
| lists | Last, replace only the three current lists with bare filenames. Require a newer release and the exact observed generation of each object. Stop on a conflict. |

The readback and generation checks in `release.py` are transport-independent policy for those future jobs. No modified installer, alias or legacy list is written. Each list replacement is conditional on its own generation. All three together are not an atomic operation. On partial failure, preserve the versioned files and reconcile live list state before further promotion.

Keep the [official release requirements](../../docs/releases.md) for manifests, provenance, SBOM and publication in force when adding the deployment jobs. The existing release workflow is unchanged.

Run the policy tests with `python3 -B -m unittest discover -s .github/desktop-release -p 'test_*.py'`. They need no network or signing access.
