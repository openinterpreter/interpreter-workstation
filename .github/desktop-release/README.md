# Desktop release

[Desktop release](../workflows/desktop-release.yml) is **off by default**. It has no dispatch, tag or pull request trigger. Only the first protected main push for a dedicated release PR qualifies. Do not rehearse with a public push. Run artifacts are visible to repository readers, including the intermediate packages kept for one day. Use only source and assets cleared for publication.

## Release order

1. Land the intended product profile, pinned runtime, submodules and app on protected main. The designated release account opens a same-repository PR changing only `package.json`'s `publicVersion` and `RELEASE_NOTES.md`. Use a new 0.2 patch starting at 0.2.288 and the existing notes marker and heading. The same account squash-merges the PR.
2. Build on Windows x64, both Mac architectures and Linux x64. Only the unprivileged jobs check out the application or run its packaging hooks.
3. The two Windows signing passes share one Azure profile. Sign the app and two helpers, package NSIS without signing access, then sign the installer. The Mac job runs one hash-pinned script without checkout for both architectures. Linux has no signing job.
4. After signing, `blockmaps` uses electron-builder’s gzip writer on the final Windows EXE and both Mac ZIPs and DMGs. It has no checkout, environment or token permissions. `files` checks every block against its signed package before uploading the seven packages, five sidecars and SHA-256/SHA-512 inventory. Every insert requires generation zero. Fetch every file at its public URL and compare its bytes before preparing any update list.
5. `lists` reads all four live generations before replacing anything. Each write requires the observed generation and a higher version. The lists contain only package basenames (updaters append `.blockmap` themselves) and also supply the website’s download links.
6. `github-release` creates a new version tag at the authorized commit and publishes its release notes and the exact checksum file verified in step 4. This final job alone has repository contents write access through its temporary GitHub token. It has no cloud identity or checkout.

On a partial failure reconcile live state first. A failure creating the GitHub release leaves the new update lists live. Never overwrite an installer or rerun a release.

## Activation requirements

Protect workflow changes and the release branch. Limit each environment to the canonical protected main push, trusted workflow and release actor. Only the job for that environment may assume its short-lived identity. Set these **non-secret repository variables** only after provisioning. Leave them unset for review.

| Environment | Variables | Scope |
| --- | --- | --- |
| sign-windows | AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID, AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_ENDPOINT, AZURE_CERTIFICATE_PROFILE | Artifact Signing on the one certificate profile |
| sign-macos | MAC_IDENTITY, MAC_SCRIPT_SHA256 | Only the signing and notarization identity for the pinned signer |
| files | GCP_WIF_PROVIDER, FILES_IDENTITY | Create versioned release objects only |
| lists | GCP_WIF_PROVIDER, LISTS_IDENTITY | Get, create and delete only `releases/latest.yml`, `releases/latest-mac.yml`, `releases/latest-linux.yml` and `releases/appimage-linux.yml` |

Linux DEB clients use `latest-linux.yml` and AppImage clients must select `appimage-linux.yml`. Each list contains one file. Both downloads remain in the verified checksum inventory. Clients that still request the same URL cannot select different lists until their channel configuration changes.

Before activation, extend the lists identity's exact object allowlist to the fourth path. If `releases/appimage-linux.yml` is absent, the release owner must first seed it separately with `ifGenerationMatch=0` and `Cache-Control: no-store`. Use the approved current AppImage release (0.2.287 for the first 0.2.288 update). Verify the public bytes against that release's trusted checksums. Use its version and releaseDate, a single `files` row with the bare AppImage basename as `url`, byte `size`, hex `sha256` and base64 `sha512`, and matching top-level `path` and `sha512`. Verify the public list and its positive storage generation. If it already exists, reconcile it without overwriting it. Missing or unreadable lists stop promotion.

Set `MAC_IDENTITY` to the workload identity provider resource name and `MAC_SCRIPT_SHA256` to the reviewed SHA-256 of [sign-macos.sh](sign-macos.sh) (`d2738adfcaf3475e05309c7eff6605e859c1b7d1fe11d46cabf4da201d8013c5`). Both the initial gate and the isolated Mac job compare the script to this variable. The signer takes the version, input directory and output directory. It returns two ZIPs and two DMGs. Keep signing material out of the repository.

Keep `DESKTOP_RELEASE_ENABLED` unset until 0.2.287 is public, the release owner approves all inputs and the identities are configured. Only `true` enables this path. A missing signer or identity stops before any artifacts are handed off. The existing manual workflow is unchanged.

Run the offline release tests with `python3 -B -m unittest discover -s .github/desktop-release -p 'test_*.py'`. A change to `release.py` also requires updating its SHA-256 in the workflow.
