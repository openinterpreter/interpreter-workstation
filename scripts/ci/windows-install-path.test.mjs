import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const script = readFileSync(new URL('./install-windows-deps.ps1', import.meta.url), 'utf8');
const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const release = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');

test('Windows native install uses local hoisted dependencies without a long virtual-store path', () => {
  assert.match(script, /Test-Path -LiteralPath \$env:GITHUB_WORKSPACE -PathType Container/);
  assert.match(script, /pnpm install --frozen-lockfile --config\.node-linker=hoisted/);
  assert.match(script, /node_modules\\\$name\\package\.json/);
  assert.doesNotMatch(script, /--virtual-store-dir/);
});

test('the dynamic import used by the native package has a declared dependency', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.pnpm.packageExtensions['@oxidezap/baileyrs@0.0.32'].dependencies['music-metadata'], manifest.dependencies['music-metadata']);
});

test('CI and official release select the Windows path without moving non-Windows installs', () => {
  for (const workflow of [ci, release]) {
    assert.match(workflow, /install-windows-deps\.ps1/);
    assert.match(workflow, /pnpm install --frozen-lockfile/);
  }
  assert.match(ci, /if: runner\.os == 'Windows'/);
  assert.match(release, /if: matrix\.os == 'windows'/);
});

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const header = read('../electron-builder/windows-installer.nsh');
const status = read('../electron-builder/windows-install-status.nsh');

test('official and internal installers inherit one-click per-machine setup without a launch action', () => {
  const builder = read('../../electron-builder.yml');
  const nsis = builder.match(/^nsis:\n((?:  .*\n)+)/m)[1];
  assert.match(nsis, /^  perMachine: true$/m);
  assert.match(nsis, /^  runAfterFinish: false$/m);
  assert.match(nsis, /^  include: scripts\/electron-builder\/windows-installer\.nsh$/m);
  assert.doesNotMatch(nsis, /oneClick: false|script:/);
  for (const profile of ['official', 'official-candidate', 'internal']) {
    const overlay = read(`../../distribution/electron-builder.${profile}.yml`);
    assert.match(overlay, /^extends: \.\/electron-builder\.yml$/m);
    assert.doesNotMatch(overlay, /^nsis:/m);
  }
  assert.match(header, /!ifndef BUILD_UNINSTALLER[\s\S]*!macro customHeader[\s\S]*windows-install-status\.nsh/);
  assert.doesNotMatch(header + status, /\b(?:Exec\w*|StartApp|doStartApp|ShellExec\w*|RunAs|System::Call)\b/i);
});

function assertInOrder(source, ...steps) {
  let offset = 0;
  for (const step of steps) {
    const index = source.indexOf(step, offset);
    assert.ok(index >= 0, `Missing or out of order: ${step}`);
    offset = index + step.length;
  }
}

test('the installed builder still provides the one-click status and completion hooks in order', () => {
  const require = createRequire(import.meta.url);
  const fromBuilder = createRequire(require.resolve('electron-builder/package.json'));
  const root = dirname(fromBuilder.resolve('app-builder-lib/package.json'));
  const template = (name) => readFileSync(join(root, 'templates/nsis', name), 'utf8');
  assertInOrder(template('installer.nsi'),
    'Var newDesktopLink', '!include "allowOnlyOneInstallerInstance.nsh"', 'RequestExecutionLevel admin',
    '!insertmacro customHeader', '!insertmacro initMultiUser', '!insertmacro customInit');
  assertInOrder(template('oneClick.nsh'),
    '!macro initMultiUser', '!ifdef INSTALL_MODE_PER_ALL_USERS', '!insertmacro setInstallModePerAllUsers');
  assertInOrder(template('multiUser.nsh'), '!macro setInstallModePerAllUsers', 'SetShellVarContext all');
  assertInOrder(template('common.nsh'),
    '!macro setLinkVars', 'StrCpy $newDesktopLink "$DESKTOP\\${SHORTCUT_NAME}.lnk"');
  assertInOrder(template('include/installer.nsh'),
    '!macro addDesktopLink', 'CreateShortCut "$newDesktopLink" "$appExe"');
  assertInOrder(template('installSection.nsh'),
    '!insertmacro setLinkVars', 'GetDlgItem $0 $0 1000', 'SendMessage $0 ${WM_SETTEXT}',
    '!insertmacro CHECK_APP_RUNNING',
    '!insertmacro installApplicationFiles', '!insertmacro addStartMenuLink',
    '!insertmacro addDesktopLink', '!insertmacro customInstall', '!insertmacro quitSuccess');
  assertInOrder(template('include/extractAppPackage.nsh'),
    '!insertmacro decompress', '!insertmacro custom_files_post_decompression');
  const checks = /!insertmacro IS_POWERSHELL_AVAILABLE\s+!insertmacro _CHECK_APP_RUNNING/;
  assert.match(template('include/allowOnlyOneInstallerInstance.nsh'), checks);
  assert.match(status, checks);
});

test('only fresh interactive installs get status, file checks and manual opening directions', () => {
  assertInOrder(status, 'IfSilent skipFirstInstall', '${StdUtils.GetAllParameters}',
    'StrCmp $installStatus "" 0 skipFirstInstall', 'IfFileExists "$INSTDIR\\*.*" skipFirstInstall',
    'StrCpy $showFirstInstall 1', 'skipFirstInstall:');
  for (const hive of ['HKLM', 'HKCU']) {
    for (const [key, value] of [['INSTALL_REGISTRY_KEY', 'InstallLocation'], ['UNINSTALL_REGISTRY_KEY', 'UninstallString']]) {
      const check = `ReadRegStr $installStatus ${hive} "\${${key}}" ${value}`;
      assertInOrder(status, check, 'StrCmp $installStatus "" 0 skipFirstInstall', 'StrCpy $showFirstInstall 1');
    }
  }
  assert.match(status, /!macro showInstallStage text\s+\$\{If\} \$showFirstInstall == 1/);
  assert.match(status, /!macro customInstall\s+\$\{If\} \$showFirstInstall == 1/);
  assertInOrder(status, '!macro customInstall', '$appExe', 'app.asar', 'UNINSTALL_FILENAME',
    'SetErrorLevel 2', 'Quit', '$newStartMenuLink', 'open Start', '${SHORTCUT_NAME}', 'File Explorer');
});

test('first install gives an unpacking estimate and recommends only a newly observed desktop link', () => {
  assertInOrder(status, '!macro customCheckAppRunning', '!insertmacro _CHECK_APP_RUNNING',
    '${If} $showFirstInstall == 1', '${AndIfNot} ${FileExists} "$newDesktopLink"',
    'StrCpy $desktopLinkWasMissing 1', '${EndIf}',
    '!insertmacro showInstallStage "Unpacking may take a few minutes"');
  assertInOrder(status, '!macro customInstall', 'Quit', '${If} ${FileExists} "$newStartMenuLink"',
    '${If} $desktopLinkWasMissing == 1', '${AndIf} ${FileExists} "$newDesktopLink"',
    '${AndIfNot} ${FileExists} "$newDesktopLink\\*.*"',
    'double-click the ${SHORTCUT_NAME} shortcut on your desktop', 'open Start and search for ${SHORTCUT_NAME}',
    '${Else}', 'open Start, search for ${SHORTCUT_NAME}', '${EndIf}',
    '${Else}', 'Start menu shortcut is missing', 'File Explorer');
});
