import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyAccountFreeProduct } from './account-free-product.mjs';
import { macUnpackedDirectory } from './mac-unpacked-directory.mjs';

const workflow = await readFile('.github/workflows/release.yml', 'utf8');
const ciWorkflow = await readFile('.github/workflows/ci.yml', 'utf8');
const signedTestWorkflow = await readFile('.github/workflows/signed-macos-test-build.yml', 'utf8');
const electronBuilderConfig = await readFile('electron-builder.yml', 'utf8');
const publishedVerifier = await readFile('scripts/ci/verify-published-release.mjs', 'utf8');
const draftReconciler = await readFile('scripts/ci/reconcile-release-draft.mjs', 'utf8');
const aliasPublisher = await readFile('scripts/ci/publish-stable-aliases.mjs', 'utf8');
const licensePolicy = JSON.parse(await readFile('licenses/release-policy.json', 'utf8'));

test('release notes are written for the version being released', async () => {
  const { publicVersion } = JSON.parse(await readFile('package.json', 'utf8'));
  const notes = await readFile('RELEASE_NOTES.md', 'utf8');
  // The first line names the version the notes describe, so a version bump
  // cannot publish the previous release's "What's new" unchanged.
  assert.equal(notes.split('\n')[0], `<!-- release-notes-for: ${publicVersion} -->`);
  assert.match(notes, /^## What's new\n\n- \S/m);
});

test('both desktop verifiers enforce the account-free policy on the packaged product', async () => {
  for (const path of ['scripts/verify-official-release-candidate.mjs', 'scripts/verify-internal-release.mjs']) {
    const source = await readFile(path, 'utf8');
    assert.match(source, /import \{ verifyAccountFreeProduct \} from '\.\/ci\/account-free-product\.mjs'/);
    assert.match(source, /^verifyAccountFreeProduct\(product\);$/m);
  }
});

for (const file of ['product.json', 'distribution/product.official.json']) {
  const product = JSON.parse(await readFile(file, 'utf8'));
  test(file + ' disables account, billing and hosted services', () => {
    verifyAccountFreeProduct(product);
  });

  for (const field of ['provider', 'url', 'anonKey', 'hostedApiBaseUrl', 'billingApiBaseUrl']) {
    test(file + ' rejects a restored or missing ' + field, () => {
      const copy = structuredClone(product);
      const target = field.endsWith('BaseUrl') ? copy.distribution : copy.distribution.auth;
      target[field] = field === 'provider' ? 'supabase' : 'synthetic';
      assert.throws(() => verifyAccountFreeProduct(copy), /Expected disabled/);
      delete target[field];
      assert.throws(() => verifyAccountFreeProduct(copy), /Expected disabled/);
    });
  }
}

test('official builds pin the subscription endpoint even over a customized community product', async () => {
  const community = JSON.parse(await readFile('product.json', 'utf8'));
  const official = JSON.parse(await readFile('distribution/product.official.json', 'utf8'));
  community.distribution.newsletterUrl = 'https://community.invalid/subscribe';
  verifyAccountFreeProduct(community);
  assert.equal(official.distribution.id, 'official');
  assert.equal(official.distribution.newsletterUrl, 'https://www.openinterpreter.com/v1/subscriptions');
  const merged = { distribution: { ...community.distribution, ...official.distribution } };
  verifyAccountFreeProduct(merged);

  for (const url of [community.distribution.newsletterUrl, '', ' ', official.distribution.newsletterUrl + '/']) {
    merged.distribution.newsletterUrl = url;
    assert.throws(() => verifyAccountFreeProduct(merged), /fixed subscription endpoint/);
  }
  delete merged.distribution.newsletterUrl;
  assert.throws(() => verifyAccountFreeProduct(merged), /fixed subscription endpoint/);
});

test('each packaging verifier requires every reviewed license notice', async () => {
  for (const scriptPath of [
    'scripts/package-smoke.mjs',
    'scripts/verify-official-release-candidate.mjs',
    'scripts/verify-internal-release.mjs',
  ]) {
    const source = await readFile(scriptPath, 'utf8');
    for (const notice of licensePolicy.noticeFiles) {
      const required = scriptPath.endsWith('package-smoke.mjs')
        ? notice.split('/').at(-1)
        : `licenses/${notice.split('/').at(-1)}`;
      assert.ok(source.includes(`'${required}'`), `${scriptPath} omits ${required}`);
    }
  }
});

test('signed macOS test builds reuse the protected signing boundary without publishing updates', () => {
  assert.match(signedTestWorkflow, /github\.actor == 'interpreterwork-automation\[bot\]'/);
  assert.match(signedTestWorkflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(signedTestWorkflow, /inputs\.confirm == 'test'/);
  assert.match(signedTestWorkflow, /environment: production-release/);
  assert.match(signedTestWorkflow, /runner: macos-26\s+arch: arm64/);
  assert.match(signedTestWorkflow, /runner: macos-15-intel\s+arch: x64/);
  assert.match(signedTestWorkflow, /pnpm run package:official -- --mac dmg zip --\$\{\{ matrix\.arch \}\} --publish never/);
  assert.match(signedTestWorkflow, /codesign --verify --deep --strict/);
  assert.match(signedTestWorkflow, /spctl --assess --type execute/);
  assert.match(signedTestWorkflow, /xcrun stapler validate/);
  assert.match(signedTestWorkflow, /pnpm run release:verify:official-candidate -- --arch=\$\{\{ matrix\.arch \}\}/);
  assert.match(signedTestWorkflow, /SOURCE_COMMIT/);
  assert.match(signedTestWorkflow, /SHA256SUMS/);
  assert.match(signedTestWorkflow, /actions\/upload-artifact@/);
  assert.doesNotMatch(signedTestWorkflow, /gh release|upload_and_verify|latest\*\.yml|AWS_ACCESS_KEY_ID|contents: write|secrets\.SENTRY_AUTH_TOKEN/);

  const certificateStep = /      - name: Prepare the passwordless macOS signing certificate\n([\s\S]*?)(?=      - name: Build signed and notarized macOS package)/;
  assert.equal(signedTestWorkflow.match(certificateStep)?.[1],
    workflow.match(certificateStep)?.[1]
      .replace(/^        id: mac_certificate\n/, '')
      .replace(/^        if: matrix\.os == 'macos'\n/, ''));
});

test('macOS candidate verifier selects the matching architecture without changing the production default', async () => {
  const source = await readFile('scripts/verify-official-release-candidate.mjs', 'utf8');
  assert.match(source, /archArg\?\.slice\('--arch='\.length\) \?\? 'arm64'/);
  assert.equal(macUnpackedDirectory('x64'), 'mac');
  assert.equal(macUnpackedDirectory('arm64'), 'mac-arm64');
  assert.throws(() => macUnpackedDirectory('ia32'), /Unsupported macOS release candidate architecture/);
  assert.match(source, /path\.join\(distRoot, macUnpackedDirectory\(arch\), 'Interpreter\.app'\)/);
});

test('Apple keychain patch matches the locked builder source and edits only a test copy', async () => {
  const manifest = JSON.parse(await readFile('package.json', 'utf8'));
  const version = manifest.devDependencies['electron-builder'];
  const patchPath = path.resolve('scripts/ci/patch-electron-builder-keychain.mjs');
  const patchSource = await readFile(patchPath, 'utf8');
  assert.ok(patchSource.includes('app-builder-lib@${version}_'));

  const pnpmStore = path.resolve('node_modules/.pnpm');
  const directory = (await readdir(pnpmStore)).find((entry) =>
    entry.startsWith(`app-builder-lib@${version}_`) && !entry.includes('patch_hash='));
  assert.ok(directory, `Missing locked app-builder-lib ${version}`);
  const relative = path.join('node_modules/.pnpm', directory,
    'node_modules/app-builder-lib/out/codeSign/macCodeSign.js');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'workstation-keychain-patch-'));
  try {
    await copyFile('package.json', path.join(temporary, 'package.json'));
    const copied = path.join(temporary, relative);
    await mkdir(path.dirname(copied), { recursive: true });
    await copyFile(path.resolve(relative), copied);
    execFileSync(process.execPath, [patchPath], { cwd: temporary, encoding: 'utf8' });
    const patched = await readFile(copied, 'utf8');
    if (version === '26.18.0') {
      assert.equal(patched, await readFile(path.resolve(relative), 'utf8'));
    }
    assert.match(patched, /importCerts\(keychainFile, certPaths, cscPasswords, keychainPassword\)/);
    assert.match(patched, /"set-key-partition-list"[^\n]+"-k", keychainPassword, keychainFile/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

function section(start, end) {
  const startIndex = workflow.indexOf(start);
  assert.notEqual(startIndex, -1, `Missing workflow section: ${start}`);
  const endIndex = end ? workflow.indexOf(end, startIndex + start.length) : workflow.length;
  assert.notEqual(endIndex, -1, `Missing workflow boundary: ${end}`);
  return workflow.slice(startIndex, endIndex);
}

test('official release is dispatched only by the InterpreterWork App from main', () => {
  const authorize = section('  authorize:', '  verify:');
  assert.match(authorize, /github\.actor == 'interpreterwork-automation\[bot\]'/);
  assert.match(authorize, /github\.ref == 'refs\/heads\/main'/);
  assert.match(authorize, /inputs\.confirm == 'release'/);
});

test('release dispatch is bound to an exact expected main commit', () => {
  const inputs = section('    inputs:', 'concurrency:');
  const expected = inputs.match(/      expected_sha:\n((?:        .*\n)+)/)?.[1];
  assert.ok(expected, 'expected_sha is not a dispatch input');
  assert.match(expected, /required: true/);
  assert.match(expected, /type: string/);
  assert.doesNotMatch(expected, /default:/);

  const authorize = section('  authorize:', '  verify:');
  const stepsStart = authorize.indexOf('    steps:\n');
  assert.ok(stepsStart >= 0);
  const firstStep = authorize.slice(stepsStart).match(/    steps:\n      - ([\s\S]*?)(?=\n      - )/)?.[1];
  assert.ok(firstStep, 'authorize has no first step');
  assert.match(firstStep, /name: Require the exact expected main commit/);
  assert.match(firstStep, /EXPECTED_SHA: \$\{\{ inputs\.expected_sha \}\}/);
  assert.match(firstStep, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(firstStep, /"\$GITHUB_REF" != refs\/heads\/main/);
  assert.match(firstStep, /"\$GITHUB_SHA" != "\$EXPECTED_SHA"/);
  assert.match(firstStep, /exit 1/);
  // The malformed-input branch must not echo the untrusted raw value into the log.
  const malformed = firstStep.match(/if \[\[ ! "\$EXPECTED_SHA" =~ [^\n]*\n([\s\S]*?)\n\s*fi\n/)?.[1];
  assert.ok(malformed, 'authorize has no malformed expected_sha branch');
  assert.match(malformed, /::error::expected_sha must be a full 40-character lowercase hex commit/);
  assert.doesNotMatch(malformed.replaceAll('${#EXPECTED_SHA}', ''), /EXPECTED_SHA/);
  // The input is passed through env, never interpolated into the script.
  assert.doesNotMatch(firstStep.split('run: |')[1] ?? '', /\$\{\{/);
});

test('no verify, build or publish job runs unless authorize succeeded', () => {
  const jobNames = [...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/^  ([a-z][a-z0-9_-]*):$/gm)].map((match) => match[1]);
  assert.deepEqual(jobNames, ['authorize', 'verify', 'build', 'publish']);
  const needsOf = (name, next) => section(`  ${name}:`, next && `  ${next}:`).match(/^    needs: (.+)$/m)?.[1] ?? '';
  assert.match(needsOf('verify', 'build'), /\bauthorize\b/);
  assert.match(needsOf('build', 'publish'), /\bauthorize\b/);
  assert.match(needsOf('publish'), /\bauthorize\b/);
  const build = section('  build:', '  publish:');
  assert.doesNotMatch(build.split('    steps:')[0], /^    if: .*always\(\)/m);
  const publish = section('  publish:');
  const publishIf = publish.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1] ?? '';
  assert.match(publishIf, /always\(\) && needs\.authorize\.result == 'success'/);
});

test('publishing authority is not exposed at job scope', () => {
  const publish = section('  publish:');
  const envStart = publish.indexOf('    env:');
  const stepsStart = publish.indexOf('    steps:', envStart);
  assert.ok(envStart >= 0 && stepsStart > envStart);
  const jobEnvironment = publish.slice(envStart, stepsStart);
  assert.doesNotMatch(jobEnvironment, /\$\{\{ secrets\./);
  assert.doesNotMatch(jobEnvironment, /GH_TOKEN:/);

  assert.equal((publish.match(/AWS_ACCESS_KEY_ID:/g) ?? []).length, 4);
  assert.equal((publish.match(/AWS_SECRET_ACCESS_KEY:/g) ?? []).length, 4);
  assert.equal((publish.match(/GH_TOKEN:/g) ?? []).length, 5);
  assert.equal((publish.match(/GITHUB_TOKEN:/g) ?? []).length, 1);
});

test('failed publish retries reuse the first exact-run metadata, never regenerate a different draft identity', () => {
  const publish = section('  publish:');
  assert.match(publish, /id: metadata[\s\S]*?reconcile-release-metadata\.mjs release/);
  assert.match(publish, /reconcile-release-metadata\.mjs release/);
  assert.match(publish, /if: steps\.metadata\.outputs\.created == 'true'[\s\S]*?name: official-release-metadata/);
  assert.ok(publish.indexOf('Preserve first-attempt release metadata') < publish.indexOf('Attest build provenance'));
});

test('passwordless Apple certificate is protected before electron-builder imports it', () => {
  const build = section('  build:', '  publish:');
  assert.match(build, /brew install openssl@3/);
  assert.match(build, /"\$openssl_bin" pkcs12 -legacy -in "\$original" -passin pass: -nodes/);
  assert.match(build, /"\$openssl_bin" pkcs12 -legacy -export[^\n]+-passout "pass:\$password"/);
  assert.doesNotMatch(build, /CSC_KEY_PASSWORD:\s*""/);
});

test('the GitHub read token is scoped to dependency installation', () => {
  const verify = section('  verify:', '  build:');
  const build = section('  build:', '  publish:');

  assert.doesNotMatch(verify.slice(0, verify.indexOf('    steps:')), /GITHUB_TOKEN:/);
  assert.doesNotMatch(build.slice(0, build.indexOf('    steps:')), /GITHUB_TOKEN:/);
  assert.equal((verify.match(/GITHUB_TOKEN:/g) ?? []).length, 1);
  // Windows and non-Windows installs are mutually exclusive. Each receives
  // only the read token needed during dependency installation.
  assert.equal((build.match(/GITHUB_TOKEN:/g) ?? []).length, 2);
  assert.match(build, /install-windows-deps\.ps1\n\s+if: matrix\.os == 'windows'\n\s+shell: pwsh\n\s+env:\n\s+GITHUB_TOKEN:/);
  assert.match(build, /pnpm install --frozen-lockfile\n\s+if: matrix\.os != 'windows'\n\s+env:[\s\S]*?GITHUB_TOKEN:/);
});

test('installed clients discover a release only after GitHub publication', () => {
  const publish = section('  publish:');
  const payloads = publish.indexOf('Upload immutable payloads to the public Supabase bucket');
  const github = publish.indexOf('Publish the GitHub release');
  const aliases = publish.indexOf('Publish stable website download aliases');
  const manifests = publish.indexOf('Publish auto-update manifests last');
  const endToEnd = publish.indexOf('Verify the published release end to end');

  assert.ok(payloads >= 0 && github > payloads && aliases > github && manifests > aliases && endToEnd > manifests);
  assert.equal(publish.indexOf('Publish the GitHub release', github + 1), -1);
  for (const filename of [
    'Interpreter-arm64.dmg',
    'Interpreter-x64.dmg',
    'Interpreter-x64.exe',
    'Interpreter-latest.AppImage',
    'Interpreter-linux-amd64.deb',
  ]) {
    assert.match(aliasPublisher, new RegExp(filename.replaceAll('.', '\\.')));
  }
  assert.match(publish, /node scripts\/ci\/publish-stable-aliases\.mjs/);
  assert.match(aliasPublisher, /'copy-object'/);
  assert.match(aliasPublisher, /Immutable source digest mismatch/);
});

test('partial publication requires verified current-run Windows and Linux jobs, not macOS assets', () => {
  const build = section('  build:', '  publish:');
  const publish = section('  publish:');
  assert.match(build, /id: mac_certificate/);
  assert.match(build, /id: mac_package/);
  assert.match(build, /always\(\) && matrix\.os == 'macos'[\s\S]*?node scripts\/ci\/write-macos-outcome\.mjs/);
  assert.match(build, /name: release-outcome-\$\{\{ matrix\.id \}\}/);
  for (const platform of ['macos-arm64', 'macos-x64']) {
    assert.match(publish, new RegExp(`name: release-outcome-${platform}`));
  }
  assert.ok(publish.indexOf('name: release-outcome-macos-x64') < publish.indexOf('node scripts/ci/release-platform-mode.mjs'));
  assert.match(publish, /needs: \[authorize, verify, build\]/);
  assert.match(publish, /always\(\) && needs\.authorize\.result == 'success'/);
  assert.match(publish, /needs\.verify\.result == 'success'/);
  assert.match(publish, /actions: read/);
  assert.match(publish, /node scripts\/ci\/release-platform-mode\.mjs/);
  for (const platform of ['windows-x64', 'linux-x64', 'macos-arm64', 'macos-x64']) {
    assert.match(publish, new RegExp(`name: official-${platform}`));
  }
  assert.equal((publish.match(/if: steps\.platforms\.outputs\.mode == 'all'/g) ?? []).length, 2);
  assert.match(publish, /test ! -e release\/latest-mac\.yml/);
  assert.match(publish, /previous macOS release remains in place; the macOS build is unavailable for this release/);
  assert.doesNotMatch(publish, /previous macOS release remains in place pending Apple notarization/);
  assert.match(publish, /--notes-file release\/RELEASE_NOTES\.md --draft=false --latest/);
  assert.match(publishedVerifier, /mode === 'all' \|\| mode === 'windows-linux'/);
  assert.match(publishedVerifier, /if \(mode === 'all'\) expectedManifestFiles\['latest-mac\.yml'\]/);
  assert.match(publishedVerifier, /Partial release unexpectedly includes macOS package/);
});

test('review CI exercises macOS outcome and release mode regressions', () => {
  assert.match(ciWorkflow, /node --test[\s\S]*?scripts\/ci\/release-platform-mode\.test\.mjs/);
  assert.match(ciWorkflow, /node --test[\s\S]*?scripts\/ci\/write-macos-outcome\.test\.mjs/);
});

test('a new dispatch refuses a published tag; an exact-run publish can resume only matching assets', () => {
  const authorize = section('  authorize:', '  verify:');
  const publish = section('  publish:');
  assert.match(authorize, /--json isDraft,targetCommitish/);
  assert.match(authorize, /"\$target" != "\$GITHUB_SHA"/);
  assert.match(authorize, /"\$draft" != true/);
  assert.match(publish, /node scripts\/ci\/reconcile-release-draft\.mjs release/);
  assert.match(draftReconciler, /publishedPlan\(expected, draft\)/);
  assert.match(publish, /node scripts\/ci\/reconcile-immutable-uploads\.mjs/);
  assert.match(publish, /--checksums release\/SHA256SUMS/);
  assert.doesNotMatch(publish, /--clobber/);
});

test('SBOM attestation scans bounded locked source dependencies, not recursive binaries', () => {
  const publish = section('  publish:');
  const prepare = publish.indexOf('Prepare bounded source dependency inventory');
  const generate = publish.indexOf('Generate SPDX software bill of materials');
  const validate = publish.indexOf('Validate source dependency SBOM for attestation');
  const attest = publish.indexOf('Attest the release SBOM');
  assert.ok(prepare >= 0 && generate > prepare && validate > generate && attest > validate);
  assert.match(publish, /cp package\.json pnpm-lock\.yaml release-sbom-source\//);
  assert.match(publish, /path: \.\/release-sbom-source/);
  assert.doesNotMatch(publish.slice(generate, validate), /^\s*path: \.$/m);
  assert.match(publish, /sbom\.packages\.length < 100/);
  assert.match(publish, /size >= 16 \* 1024 \* 1024/);
  assert.match(publish, /fs\.writeFileSync\(file, compact\)/);
});

test('release packaging does not rebuild N-API native dependencies', () => {
  assert.match(electronBuilderConfig, /^npmRebuild: false$/m);
});

test('Linux release verification follows electron-builder architecture names', () => {
  const build = section('  build:', '  publish:');
  const linuxVerification = build.slice(
    build.indexOf('      - name: Verify Linux release artifacts'),
    build.indexOf('      - name: Upload immutable build output'),
  );

  assert.match(linuxVerification, /Interpreter-linux-x86_64-\$\{\{ needs\.authorize\.outputs\.version \}\}\.AppImage/);
  assert.match(linuxVerification, /Interpreter-linux-amd64-\$\{\{ needs\.authorize\.outputs\.version \}\}\.deb/);
  assert.doesNotMatch(linuxVerification, /Interpreter-linux-x64-/);
});

test('macOS release and signed test builds prepend the transient codesign timestamp retry wrapper', () => {
  const build = section('  build:', '  publish:');
  assert.match(build, /PATH="\$PWD\/scripts\/ci\/codesign-bin:\$PATH" pnpm run package:official -- --mac dmg zip --\$\{\{ matrix\.arch \}\} --publish never/);
  assert.match(signedTestWorkflow, /PATH="\$PWD\/scripts\/ci\/codesign-bin:\$PATH" pnpm run package:official -- --mac dmg zip --\$\{\{ matrix\.arch \}\} --publish never/);
  assert.match(ciWorkflow, /node --test[\s\S]*?scripts\/ci\/codesign-retry\.test\.mjs/);
});
