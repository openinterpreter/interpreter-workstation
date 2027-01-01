# Official releases

The [automated desktop release](../.github/desktop-release/README.md) is disabled by default. It verifies the published packages and checksums before updating the three lists, then creates a GitHub release with notes and checksums. The manual workflow’s separate attestations and parts list are outside this first automated release.

## Manual release workflow

Interpreter Workstation has one public source tree and one public production
release implementation. The official product is a configured and signed build
of this repository, not a private fork.

### What counts as an official manual build

The manual workflow requires all of the following.

- source is the exact protected `main` commit named by the GitHub release;
- the checked-in `distribution/product.official.json` profile is used;
- every submodule and the bundled OIX release are pinned and recorded;
- any published macOS applications are Developer ID signed, notarized, and stapled;
- Windows applications and installers carry a valid Authenticode signature;
- Linux packages come from the same workflow run and source commit;
- `SHA256SUMS`, `RELEASE-MANIFEST.json`, and `SBOM.spdx.json` are published;
- GitHub records both build-provenance and SBOM attestations for the artifacts;
- each platform's verified binaries reach the public release bucket and the
  GitHub release becomes public before that platform's auto-update manifests
  are published, so clients never discover an unverified or hidden package.

When both macOS package jobs fail after Windows signing and Linux package
verification have succeeded, the same official workflow can publish **Windows
and Linux only** from that exact run. It does not upload a macOS package, update
the macOS download aliases, or advance `latest-mac.yml`; existing macOS clients
remain on their previous release. The release notes and manifest identify the
platforms actually published. A later full retry must satisfy the macOS
signature, notarization, and stapling gates before advancing macOS.

The manual workflow also accepts the explicit `windows-linux` platform choice
when Apple signing should not be attempted. This choice schedules only the
Windows and Linux build jobs; the current-run verifier rejects an unexpected
macOS job or an incomplete/failed Windows or Linux job. The default `all`
choice retains the full four-platform build and its existing macOS failure
fallback. A later full-platform retry must use the same protected source
commit for that version and pass the Apple gates before publishing macOS.

A local package, a pull-request artifact, or an internal candidate is useful
for review but is not an official build.

## Signed macOS test builds

The manual `Signed macOS test build` workflow builds both Apple Silicon and
Intel packages from protected `main` after the dedicated automation identity
dispatches it with confirmation `test`. It uses the protected signing
environment, verifies Developer ID signing, notarization and stapling, and
uploads only the installable DMG/ZIP files, per-architecture SHA-256 checksums,
and exact source commit. It does **not** publish an update manifest, upload to
the production download bucket, create a release, or change the latest release.

For a prerelease, a maintainer must verify the successful workflow run, exact
source commit, signatures, notarization, and artifact checksums after download;
then attach the verified packages and a combined `SHA256SUMS` to a clearly
labeled GitHub prerelease using the repository's authorized publishing identity.
Do not attach an unsigned candidate or include `latest*.yml` update manifests.
The test build and prerelease are not a production release or auto-update.

## Release authority

The `Official release` workflow is manual, accepts only the protected `main`
branch, and hard-gates the initiating GitHub actor to the dedicated
`interpreterwork` automation identity. Signing and storage
credentials live only in the `production-release` GitHub Environment. The
environment requires explicit approval from the project owner before jobs can
use those credentials or publish a release.

The workflow deliberately separates source verification, platform packaging,
and final publication. GitHub Actions logs may identify certificates, files,
and public service coordinates; they must never print private keys, passwords,
client secrets, or storage write credentials.

Storage credentials are scoped to the upload steps, and the workflow publishes
the auto-update manifests only after the immutable payloads and GitHub release
are public. Those manifests are the final commit point for installed clients.

## Release procedure

1. Merge a version bump and all intended release changes to protected `main`.
2. Confirm all required CI and DCO checks pass on that commit.
3. Dispatch `Official release` from `main` with confirmation `release`,
   `expected_sha` set to the full 40-character `main` commit preflighted in
   step 2, and the `all` platform choice (default), or explicitly choose
   `windows-linux` when macOS signing must not run. The first job refuses the
   run, before any build, if `main` has moved and the run's commit differs from
   `expected_sha`; preflight the new commit and dispatch again.
4. Review and approve the pending `production-release` deployment.
5. Let every platform build and signature check finish. If macOS packaging
   fails, confirm the Windows/Linux-only gate accepted both successful build
   jobs from the current run and left macOS unpublished.
6. Review and approve final publication if GitHub requests a second deployment
   approval.
7. Verify the public GitHub release, Supabase update manifests, and one clean
   installation/update on each **published** operating-system family.

The workflow reuses an existing version tag only for a retry at its **exact
original commit**. A different commit must advance `publicVersion`; it cannot
replace an already published binary under the old tag.

### Interrupted publication

For an unpublished exact-commit retry, the publisher checks the local
`SHA256SUMS`, source/run manifest, and every existing GitHub draft asset's
size and SHA-256 before adding only absent assets. It then checks every
versioned public installer and blockmap against the complete remote SHA-256,
preserves matching objects, and uploads only confirmed missing objects. A
failed upload may have completed remotely: the retry reads and hashes the
object before another PUT. A mismatch, incomplete listing, or unavailable
read stops publication rather than overwriting an asset. This is an ordinary
protected workflow step, not a standalone repair command.

The unversioned release metadata, download aliases, and auto-update manifests
are current-version pointers, not immutable package objects. Metadata is
published only after the GitHub release becomes public; the update manifests
remain last. A change merged after a workflow was dispatched cannot alter a
rerun at the old workflow SHA. Do not use a different release revision to
overwrite that older draft; prepare a distinct version instead.

## Verifying a download

Download the relevant binary and `SHA256SUMS` from the GitHub release, then
verify its digest with the platform's SHA-256 tool. GitHub CLI can validate the
signed provenance record:

```bash
gh attestation verify ./Interpreter-<platform>-<arch>-<version>.<ext> \
  --repo openinterpreter/interpreter-workstation
```

`RELEASE-MANIFEST.json` ties the files to the source commit, OIX release,
submodule commits, and workflow run. `SBOM.spdx.json` inventories the locked
application source dependencies; it does not replace package inspection.
Platform-native signature inspection remains an independent verification
boundary and should also be used for managed deployment.

## Reproducibility boundary

The repository makes the source inputs and build recipe public and pins runtime
inputs. Apple notarization timestamps, Authenticode timestamps, Electron
packaging metadata, and platform toolchains can keep independently rebuilt
archives from being byte-for-byte identical. The supported reproducibility
claim is therefore traceable inputs plus verifiable CI provenance, not a false
promise that every archive is bit-identical on arbitrary machines.
