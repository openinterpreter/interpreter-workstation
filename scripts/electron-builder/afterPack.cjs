#!/usr/bin/env node

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { listPackage } = require('@electron/asar');
const { assertBundledCodexSkills } = require('./checkBundledCodexSkills.cjs');

function listAsarEntries(archivePath) {
  return listPackage(archivePath);
}

// A transitive Jimp/whatwg-url import runs before the main window exists. The
// dependency is explicit in package.json so electron-builder keeps it, and the
// final archive must contain the entry points used by whatwg-url. Fail the
// build rather than shipping another installer that crashes on first launch.
function assertStartupUrlDependencies(resourcesRoot, listEntries = listAsarEntries) {
  const archivePath = path.join(resourcesRoot, 'app.asar');
  if (!fs.existsSync(archivePath)) {
    throw new Error('[afterPack] Missing app.asar for startup dependency verification');
  }
  const entries = new Set(listEntries(archivePath).map((entry) => entry.replaceAll('\\', '/').replace(/^\//, '')));
  for (const required of [
    'node_modules/whatwg-url/lib/url-state-machine.js',
    'node_modules/@exodus/bytes/package.json',
    'node_modules/@exodus/bytes/encoding.js',
    'node_modules/@exodus/bytes/whatwg.js',
  ]) {
    if (!entries.has(required)) {
      throw new Error(`[afterPack] Missing main-process startup dependency in app.asar: ${required}`);
    }
  }
}

const FORBIDDEN_ASAR_RESOURCE_PREFIXES = [
  'resources/oix/',
  'resources/pdfcpu/',
  'resources/smart-turn/',
  'resources/js-repl-runtime/',
  'resources/cua-driver/',
];

function assertNoDuplicateResourcesInAsar(resourcesRoot, listEntries = listAsarEntries) {
  const archivePath = path.join(resourcesRoot, 'app.asar');
  if (!fs.existsSync(archivePath)) {
    throw new Error('[afterPack] Missing app.asar for duplicate-resource verification');
  }
  for (const rawEntry of listEntries(archivePath)) {
    const normalized = rawEntry.replaceAll('\\', '/').replace(/^\/+/, '');
    for (const prefix of FORBIDDEN_ASAR_RESOURCE_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        throw new Error(`[afterPack] Duplicate extraResource directory leaked into app.asar: ${normalized}`);
      }
    }
    if (normalized.endsWith('.map')) {
      throw new Error(`[afterPack] Source map leaked into app.asar: ${normalized}`);
    }
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function pruneSimpleRuntimeDocs(resourcesRoot) {
  const docsDir = path.join(resourcesRoot, 'simple-interface-runtime', 'node_modules', 'next', 'dist', 'docs');
  if (fs.existsSync(docsDir)) {
    fs.rmSync(docsDir, { recursive: true, force: true });
    console.log('[afterPack] Pruned simple-interface-runtime next/dist/docs');
    return true;
  }
  return false;
}

function deduplicateBundledOixAliasBinary(resourcesRoot, isWin = false) {
  if (isWin) return false;
  const binDir = path.join(resourcesRoot, 'oix', 'bin');
  const interpreterPath = path.join(binDir, 'interpreter');
  const aliasPath = path.join(binDir, 'i');
  if (!fs.existsSync(interpreterPath) || !fs.existsSync(aliasPath)) {
    return false;
  }
  const aliasStat = fs.lstatSync(aliasPath);
  if (aliasStat.isSymbolicLink() || !aliasStat.isFile()) {
    return false;
  }
  const interpreterStat = fs.lstatSync(interpreterPath);
  if (!interpreterStat.isFile() || aliasStat.size !== interpreterStat.size) {
    return false;
  }
  if (sha256File(aliasPath) !== sha256File(interpreterPath)) {
    return false;
  }
  fs.unlinkSync(aliasPath);
  fs.symlinkSync('interpreter', aliasPath);
  console.log(`[afterPack] Deduplicated oix/bin/i -> interpreter (${Math.round(aliasStat.size / (1024 * 1024))} MiB saved)`);
  return true;
}

function findPackageInNodeModulesDir(nodeModulesDir, packageName) {
  if (!fs.existsSync(nodeModulesDir)) return null;
  const directPath = path.join(nodeModulesDir, packageName);
  if (fs.existsSync(directPath)) return directPath;
  const pnpmDir = path.join(nodeModulesDir, '.pnpm');
  if (!fs.existsSync(pnpmDir)) return null;
  const pkgNameEscaped = packageName.replace(/\//g, '+');
  for (const entry of fs.readdirSync(pnpmDir)) {
    if (entry.startsWith(`${pkgNameEscaped}@`)) {
      const nestedPath = path.join(pnpmDir, entry, 'node_modules', packageName);
      if (fs.existsSync(nestedPath)) return nestedPath;
    }
  }
  return null;
}

function pruneUnpackedForeignOnnxBinaries(appRoot, normalizedPlatform, arch) {
  const nodeModulesDir = path.join(appRoot, 'node_modules');
  const onnxPkgDir = findPackageInNodeModulesDir(nodeModulesDir, 'onnxruntime-node');
  if (!onnxPkgDir) return 0;
  const binRoot = path.join(onnxPkgDir, 'bin');
  if (!fs.existsSync(binRoot)) return 0;

  let removedDirs = 0;
  for (const napiEntry of fs.readdirSync(binRoot, { withFileTypes: true })) {
    if (!napiEntry.isDirectory()) continue;
    const napiDir = path.join(binRoot, napiEntry.name);
    for (const osEntry of fs.readdirSync(napiDir, { withFileTypes: true })) {
      const osDir = path.join(napiDir, osEntry.name);
      if (!osEntry.isDirectory()) continue;
      if (osEntry.name !== normalizedPlatform) {
        fs.rmSync(osDir, { recursive: true, force: true });
        removedDirs += 1;
        continue;
      }
      for (const archEntry of fs.readdirSync(osDir, { withFileTypes: true })) {
        if (!archEntry.isDirectory()) continue;
        if (archEntry.name !== arch) {
          fs.rmSync(path.join(osDir, archEntry.name), { recursive: true, force: true });
          removedDirs += 1;
        }
      }
    }
  }
  if (removedDirs > 0) {
    console.log(`[afterPack] Pruned ${removedDirs} foreign onnxruntime-node binary director${removedDirs === 1 ? 'y' : 'ies'} for ${normalizedPlatform}-${arch}`);
  }
  return removedDirs;
}

function copyOptionalFile(source, destination) {
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  return true;
}

function copyDirectory(source, destination) {
  if (!fs.existsSync(source)) {
    throw new Error(`[afterPack] Missing directory to copy: ${source}`);
  }
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true });
}

function wildcardMatches(pattern, value) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

function assertBundledRelayLibvipsPolicy(resourcesRoot, runtimeName = 'browser-extension-relay') {
  const scopeDir = path.join(resourcesRoot, runtimeName, 'node_modules', '@img');
  if (!fs.existsSync(scopeDir)) return;

  const packageDirs = fs.readdirSync(scopeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('sharp-libvips-'));
  if (packageDirs.length === 0) return;

  const policyPath = path.join(resourcesRoot, 'licenses', 'release-policy.json');
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  for (const packageDir of packageDirs) {
    const manifestPath = path.join(scopeDir, packageDir.name, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const family = policy.licenseFamilies.find(
      (item) => wildcardMatches(item.packagePattern, manifest.name) && item.version === manifest.version,
    );
    if (!family) {
      throw new Error(
        `[afterPack] Bundled relay LGPL package has no reviewed release policy: ${manifest.name}@${manifest.version}`,
      );
    }
    if (manifest.license !== family.inventoryLicense) {
      throw new Error(
        `[afterPack] Bundled relay license drifted for ${manifest.name}@${manifest.version}: ${manifest.license}`,
      );
    }
    for (const required of [family.notice, family.licenseText, family.incorporatedLicenseText]) {
      const relativePath = required.replace(/^licenses\//, '');
      if (!fs.existsSync(path.join(resourcesRoot, 'licenses', relativePath))) {
        throw new Error(`[afterPack] Missing bundled relay LGPL compliance file: ${required}`);
      }
    }
    console.log(
      `[afterPack] Verified bundled relay LGPL policy: ${manifest.name}@${manifest.version}`,
    );
  }
}

function copyWindowsRuntimeDlls(targetDir) {
  const dllNames = [
    'vcruntime140.dll',
    'vcruntime140_1.dll',
    'msvcp140.dll',
    'concrt140.dll',
  ];
  for (const dllName of dllNames) {
    const candidates = [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', dllName),
      path.join('C:\\Python312', dllName),
    ];
    const copied = candidates.some((candidate) => copyOptionalFile(candidate, path.join(targetDir, dllName)));
    if (!copied) {
      throw new Error(`[afterPack] Missing required Windows runtime DLL: ${dllName}`);
    }
  }
}

// Electron marks ffmpeg.dll as a /DELAYLOAD Windows dependency (electron/electron#46151,
// shipping since 34.4.0). It must sit next to the .exe; if a stale dist cache or a botched
// pack drops it, the renderer dies at startup with HandleDelayLoadFailureCommon before any
// JS runs (Sentry #1191 on the 40.9.3 build). electron-builder bundles it from the Electron
// dist by default, so this is a fail-fast guard against a broken Windows artifact, not a copy.
function assertWindowsDelayLoadDlls(appOutDir) {
  const dllName = 'ffmpeg.dll';
  const dllPath = path.join(appOutDir, dllName);
  if (!fs.existsSync(dllPath)) {
    throw new Error(`[afterPack] Missing delay-loaded Windows runtime DLL next to the executable: ${dllPath}`);
  }
}

function getRequiredBundledResourcePaths(resourcesRoot, platform, arch) {
  const isWin = platform === 'win32' || platform === 'windows';
  const binarySuffix = isWin ? '.exe' : '';
  const sharedResourcePaths = [
    path.join(resourcesRoot, 'licenses', 'NOTICE'),
    path.join(resourcesRoot, 'licenses', 'THIRD_PARTY_NOTICES.md'),
    path.join(resourcesRoot, 'licenses', 'sharp-libvips-v1.2.4-THIRD-PARTY-NOTICES.md'),
    path.join(resourcesRoot, 'licenses', 'sharp-libvips-v1.3.2-THIRD-PARTY-NOTICES.md'),
    path.join(resourcesRoot, 'licenses', 'sharp-libvips-v1.3.3-THIRD-PARTY-NOTICES.md'),
    path.join(resourcesRoot, 'licenses', 'LGPL-3.0.txt'),
    path.join(resourcesRoot, 'licenses', 'GPL-3.0.txt'),
    path.join(resourcesRoot, 'licenses', 'release-policy.json'),
    path.join(resourcesRoot, 'oix', 'bin', `interpreter${binarySuffix}`),
    path.join(resourcesRoot, 'oix', 'bin', `i${binarySuffix}`),
    path.join(resourcesRoot, 'oix', 'bin', `codex-code-mode-host${binarySuffix}`),
    path.join(resourcesRoot, 'oix', 'codex-package.json'),
    path.join(resourcesRoot, 'oix', 'codex-path', `rg${binarySuffix}`),
  ];
  if (!isWin) {
    sharedResourcePaths.push(
      path.join(resourcesRoot, 'oix', 'codex-resources', 'zsh', 'bin', 'zsh'),
    );
  }
  const jsReplRuntimePaths = [
    path.join(resourcesRoot, 'js-repl-runtime', 'package.json'),
    path.join(resourcesRoot, 'js-repl-runtime', 'node_modules', 'playwright-core', 'package.json'),
    path.join(resourcesRoot, 'js-repl-runtime', 'node_modules', 'interpreter-browser-control', 'package.json'),
    path.join(resourcesRoot, 'js-repl-runtime', 'kernel', 'kernel.cjs'),
    path.join(resourcesRoot, 'js-repl-runtime', 'kernel', 'meriyah.umd.min.cjs'),
  ];
  const relayRuntimePaths = [
    path.join(resourcesRoot, 'browser-extension-relay', 'package.json'),
    path.join(resourcesRoot, 'browser-extension-relay', 'runtime-manifest.json'),
    path.join(resourcesRoot, 'browser-extension-relay', 'dist', 'start-relay-server.js'),
    path.join(resourcesRoot, 'browser-extension-relay', 'dist', 'extension', 'manifest.json'),
    path.join(resourcesRoot, 'browser-extension-relay', 'node_modules', 'hono', 'package.json'),
  ];
  const simpleRuntimePaths = [
    path.join(resourcesRoot, 'simple-interface-runtime', 'runtime-manifest.json'),
    path.join(resourcesRoot, 'simple-interface-runtime', 'node_modules', 'next', 'package.json'),
    path.join(resourcesRoot, 'simple-interface-runtime', 'node_modules', 'react', 'package.json'),
  ];

  if (platform === 'darwin' || platform === 'mac') {
    return [
      ...sharedResourcePaths,
      path.join(resourcesRoot, 'pdfcpu', 'pdfcpu'),
      ...jsReplRuntimePaths,
      ...relayRuntimePaths,
      ...simpleRuntimePaths,
      path.join(resourcesRoot, 'qwen-asr', `darwin-${arch}`, 'qwen_asr'),
      path.join(resourcesRoot, 'cua-driver', 'cua-driver'),
      path.join(resourcesRoot, 'cua-driver', 'tool-metadata.json'),
      path.join(resourcesRoot, 'cua-driver', 'macos-agent-activity-overlay.jxa'),
      path.join(resourcesRoot, 'interpreter-overlay', 'accessibility-tree'),
      path.join(resourcesRoot, 'interpreter-overlay', 'ax-set-focused-text'),
      path.join(resourcesRoot, 'interpreter-overlay', 'focus-window'),
      path.join(resourcesRoot, 'interpreter-overlay', 'keyboard-monitor'),
      path.join(resourcesRoot, 'interpreter-overlay', 'progressive-blur'),
      path.join(resourcesRoot, 'interpreter-overlay', 'speech-recognizer'),
      path.join(resourcesRoot, 'interpreter-overlay', 'verified-point'),
      path.join(resourcesRoot, 'interpreter-overlay', 'window-tracker'),
      path.join(resourcesRoot, 'interpreter-overlay', 'native', 'window_pin.node'),
    ];
  }

  if (platform === 'linux') {
    return [
      ...sharedResourcePaths,
      path.join(resourcesRoot, 'pdfcpu', 'pdfcpu'),
      ...jsReplRuntimePaths,
      ...relayRuntimePaths,
      ...simpleRuntimePaths,
      path.join(resourcesRoot, 'qwen-asr', `linux-${arch}`, 'qwen_asr'),
    ];
  }

  if (platform === 'win32' || platform === 'windows') {
    return [
      ...sharedResourcePaths,
      path.join(resourcesRoot, 'codex-command-runner.exe'),
      path.join(resourcesRoot, 'pdfcpu', 'pdfcpu.exe'),
      path.join(resourcesRoot, 'codex-windows-sandbox-setup.exe'),
      ...jsReplRuntimePaths,
      ...relayRuntimePaths,
      ...simpleRuntimePaths,
      path.join(resourcesRoot, 'cua-driver', 'windows-uia.ps1'),
      path.join(resourcesRoot, 'interpreter-overlay', 'native', 'window_pin.node'),
    ];
  }

  return [];
}

function assertRequiredBundledResources(resourcesRoot, platform, arch) {
  for (const requiredPath of getRequiredBundledResourcePaths(resourcesRoot, platform, arch)) {
    if (!fs.existsSync(requiredPath)) {
      throw new Error(`[afterPack] Missing required bundled resource: ${requiredPath}`);
    }
  }

  const simpleRuntimeDir = path.join(resourcesRoot, 'simple-interface-runtime');
  const simpleManifest = JSON.parse(fs.readFileSync(path.join(simpleRuntimeDir, 'runtime-manifest.json'), 'utf8'));
  const normalizedPlatform = platform === 'mac' ? 'darwin' : platform === 'windows' ? 'win32' : platform;
  if (simpleManifest.platform !== normalizedPlatform || simpleManifest.arch !== arch) {
    throw new Error(`[afterPack] Wrong bundled Simple runtime: ${simpleManifest.platform}-${simpleManifest.arch}; expected ${normalizedPlatform}-${arch}`);
  }
  const expectedNext = JSON.parse(fs.readFileSync(path.join(simpleRuntimeDir, 'package.json'), 'utf8')).dependencies.next;
  const actualNext = JSON.parse(fs.readFileSync(path.join(simpleRuntimeDir, 'node_modules', 'next', 'package.json'), 'utf8')).version;
  if (actualNext !== expectedNext) {
    throw new Error(`[afterPack] Wrong bundled Next.js version: ${actualNext}; expected ${expectedNext}`);
  }

  const liveRelayTreePath = path.join(resourcesRoot, 'browser-extension-relay');
  const relayArchivePath = path.join(resourcesRoot, 'browser-extension-relay.zip');
  if (!fs.existsSync(liveRelayTreePath)) {
    throw new Error(`[afterPack] Missing required bundled resource: ${liveRelayTreePath}`);
  }
  if (fs.existsSync(relayArchivePath)) {
    throw new Error(`[afterPack] Packaged app must not include a relay archive: ${relayArchivePath}`);
  }
  assertBundledRelayLibvipsPolicy(resourcesRoot);
  assertBundledRelayLibvipsPolicy(resourcesRoot, 'simple-interface-runtime');
}

function getMacExtraResourceBinariesForSigning(resourcesRoot) {
  const binaries = [];
  const addIfExists = (binaryPath) => {
    if (fs.existsSync(binaryPath) && !fs.lstatSync(binaryPath).isSymbolicLink()) {
      binaries.push(binaryPath);
    }
  };

  for (const binary of [
    path.join('oix', 'bin', 'interpreter'),
    path.join('oix', 'bin', 'i'),
    path.join('oix', 'bin', 'codex-code-mode-host'),
    path.join('oix', 'codex-path', 'rg'),
    path.join('oix', 'codex-resources', 'zsh', 'bin', 'zsh'),
  ]) {
    addIfExists(path.join(resourcesRoot, binary));
  }
  addIfExists(path.join(resourcesRoot, 'pdfcpu', 'pdfcpu'));
  addIfExists(path.join(resourcesRoot, 'cua-driver', 'cua-driver'));

  const overlayHelpersDir = path.join(resourcesRoot, 'interpreter-overlay');
  const overlayHelpers = [
    'accessibility-tree',
    'ax-set-focused-text',
    'focus-window',
    'keyboard-monitor',
    'progressive-blur',
    'speech-recognizer',
    'verified-point',
    'window-tracker',
  ];
  for (const helper of overlayHelpers) {
    addIfExists(path.join(overlayHelpersDir, helper));
  }
  addIfExists(path.join(overlayHelpersDir, 'native', 'window_pin.node'));

  return binaries;
}

async function afterPack(context) {
  console.log('[afterPack] Starting post-pack processing...');

  const { appOutDir, packager, arch: _arch } = context;
  const platform = packager.platform.name;
  const isWin = platform === 'win32' || platform === 'windows';
  const isMac = platform === 'darwin' || platform === 'mac';
  const isLinux = platform === 'linux';
  const arch = (_arch === 3 || _arch === 'arm64') ? 'arm64' : 'x64';
  const platformArch = isMac ? `darwin-${arch}` : isWin ? `win32-${arch}` : `linux-${arch}`;

  const appName = packager?.appInfo?.productFilename ?? packager?.appInfo?.name;
  if (!appName) {
    throw new Error('[afterPack] App name not found');
  }

  console.log('[afterPack] Platform:', platform, 'Arch:', arch);
  console.log('[afterPack] Platform-Arch:', platformArch);
  console.log('[afterPack] App name:', appName);
  console.log('[afterPack] Output directory:', appOutDir);

  const resourcesRoot = isMac
    ? path.join(appOutDir, `${appName}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');

  console.log('[afterPack] Resources root:', resourcesRoot);

  if (!fs.existsSync(resourcesRoot)) {
    throw new Error(`[afterPack] Resources directory not found: ${resourcesRoot}`);
  }

  pruneSimpleRuntimeDocs(resourcesRoot);
  deduplicateBundledOixAliasBinary(resourcesRoot, isWin);
  assertRequiredBundledResources(resourcesRoot, platform, arch);
  assertStartupUrlDependencies(resourcesRoot);
  assertNoDuplicateResourcesInAsar(resourcesRoot);

  if (isWin) {
    console.log('[afterPack] Copying Windows runtime DLLs for packaged app...');
    copyWindowsRuntimeDlls(appOutDir);
    copyWindowsRuntimeDlls(resourcesRoot);
    assertWindowsDelayLoadDlls(appOutDir);
  }

  assertBundledCodexSkills(path.join(resourcesRoot, 'codex-skills'));
  if (isMac) {
    const appBundleRoot = path.join(appOutDir, `${appName}.app`);
    const sourceFinderSyncExtension = path.join(
      process.cwd(),
      'dist-electron',
      'finder-sync',
      'InterpreterFinderSync.appex',
    );
    const targetFinderSyncExtension = path.join(
      appBundleRoot,
      'Contents',
      'PlugIns',
      'InterpreterFinderSync.appex',
    );
    copyDirectory(sourceFinderSyncExtension, targetFinderSyncExtension);
    console.log('[afterPack] Copied Finder Sync extension:', targetFinderSyncExtension);
  }

  const hasAsar = fs.existsSync(path.join(resourcesRoot, 'app.asar'));
  const appRoot = hasAsar
    ? path.join(resourcesRoot, 'app.asar.unpacked')
    : path.join(resourcesRoot, 'app');

  console.log('[afterPack] hasAsar:', hasAsar, 'appRoot:', appRoot);
  const normalizedTargetPlatform = isMac ? 'darwin' : isWin ? 'win32' : 'linux';
  pruneUnpackedForeignOnnxBinaries(appRoot, normalizedTargetPlatform, arch);

  // NOTE(victor): Helper to find package in node_modules, handles pnpm .pnpm structure
  const findPackageInNodeModules = (nodeModulesDir, packageName) => {
    if (!fs.existsSync(nodeModulesDir)) return null;

    const directPath = path.join(nodeModulesDir, packageName);
    if (fs.existsSync(directPath)) return directPath;

    const pnpmDir = path.join(nodeModulesDir, '.pnpm');
    if (!fs.existsSync(pnpmDir)) return null;

    const entries = fs.readdirSync(pnpmDir);
    const pkgNameEscaped = packageName.replace(/\//g, '+');
    for (const entry of entries) {
      if (entry.startsWith(pkgNameEscaped + '@')) {
        const nestedPath = path.join(pnpmDir, entry, 'node_modules', packageName);
        if (fs.existsSync(nestedPath)) return nestedPath;
      }
    }
    return null;
  };

  // NOTE(victor): Helper to find all possible node_modules locations
  const getNodeModulesDirs = () => {
    const dirs = [];
    if (fs.existsSync(appRoot)) {
      const appNodeModules = path.join(appRoot, 'node_modules');
      if (fs.existsSync(appNodeModules)) dirs.push(appNodeModules);
    }
    return dirs;
  };

  const nodeModulesDirs = getNodeModulesDirs();
  console.log('[afterPack] node_modules directories:', nodeModulesDirs);

  if (isMac || isLinux) {
    const libvipsPlatform = isMac ? 'darwin' : 'linux';
    const expectedPackage = `@img/sharp-libvips-${libvipsPlatform}-${arch}`;
    const asarPath = path.join(resourcesRoot, 'app.asar');
    const packagedPathFragment = `/node_modules/${expectedPackage}/`;
    const packagedInsideAsar = fs.existsSync(asarPath)
      && listAsarEntries(asarPath).some((entry) => entry.includes(packagedPathFragment));
    const packageRoot = nodeModulesDirs
      .map((nodeModulesDir) => findPackageInNodeModules(nodeModulesDir, expectedPackage))
      .find(Boolean);

    if (packagedInsideAsar && !packageRoot) {
      throw new Error(
        `[afterPack] LGPL shared-library package is trapped inside ASAR: ${expectedPackage}`,
      );
    }
    if (!packagedInsideAsar && !packageRoot) {
      console.log(
        `[afterPack] ${expectedPackage} is present in the conservative license inventory but is not bundled in this artifact`,
      );
    }
    if (!packageRoot) {
      // Nothing in this target artifact links or distributes the optional package.
      // Notices are still included because the lockfile inventory is deliberately conservative.
    } else {
      const libraryFiles = [];
      const collectLibraries = (directory) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const entryPath = path.join(directory, entry.name);
          if (entry.isDirectory()) collectLibraries(entryPath);
          else if (
            entry.isFile()
            && (entry.name.includes('.dylib') || entry.name.includes('.so.'))
          ) {
            libraryFiles.push(entryPath);
          }
        }
      };
      collectLibraries(packageRoot);
      if (libraryFiles.length === 0) {
        throw new Error(`[afterPack] No replaceable shared libraries found in ${packageRoot}`);
      }
      console.log(
        `[afterPack] Verified ${libraryFiles.length} replaceable LGPL/shared libraries in ${expectedPackage}`,
      );
    }
  }

  // --- macOS binary signing ---
  if (isMac) {
    console.log('[afterPack] Building macOS binary signing list...');
    const toSign = [];

    const addFilesFromDir = (dir, filter) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile() && (!filter || filter(name))) toSign.push(p);
      }
    };

    const scanDirRecursive = (dir, filter) => {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir);
      for (const entry of entries) {
        const fullPath = path.join(dir, entry);
        const stat = fs.lstatSync(fullPath);
        if (stat.isSymbolicLink()) {
          continue;
        }
        if (stat.isDirectory()) {
          scanDirRecursive(fullPath, filter);
        } else if (stat.isFile() && (!filter || filter(entry, stat))) {
          toSign.push(fullPath);
        }
      }
    };

    // Ripgrep binary
    for (const nmDir of nodeModulesDirs) {
      const ripgrepPkg = findPackageInNodeModules(nmDir, '@vscode/ripgrep');
      if (ripgrepPkg) {
        const rgBin = path.join(ripgrepPkg, 'bin', 'rg');
        if (fs.existsSync(rgBin)) {
          console.log('[afterPack] Adding ripgrep binary for signing...');
          toSign.push(rgBin);
        }
      }
    }

    for (const binaryPath of getMacExtraResourceBinariesForSigning(resourcesRoot)) {
      console.log('[afterPack] Adding extraResource binary for signing:', binaryPath);
      toSign.push(binaryPath);
    }

    const relayRuntimeDir = path.join(resourcesRoot, 'browser-extension-relay');
    if (fs.existsSync(relayRuntimeDir)) {
      console.log('[afterPack] Adding browser-extension-relay native binaries for signing...');
      scanDirRecursive(relayRuntimeDir, (name) => name.endsWith('.node') || name.endsWith('.dylib'));
    }

    // Next's platform-native compiler and image libraries live outside ASAR.
    // Sign them with the app so cold startup also works under hardened runtime.
    scanDirRecursive(path.join(resourcesRoot, 'simple-interface-runtime'),
      (name) => name.endsWith('.node') || name.endsWith('.dylib'));

    const opts = packager.platformSpecificBuildOptions || {};
    opts.binaries = Array.from(new Set([...(opts.binaries || []), ...toSign]));
    packager.platformSpecificBuildOptions = opts;
    console.log('[afterPack] Will sign', opts.binaries.length, 'extra binaries');
  }

  console.log('[afterPack] Post-pack processing complete');
}

module.exports = afterPack;
module.exports.assertRequiredBundledResources = assertRequiredBundledResources;
module.exports.assertBundledRelayLibvipsPolicy = assertBundledRelayLibvipsPolicy;
module.exports.copyWindowsRuntimeDlls = copyWindowsRuntimeDlls;
module.exports.assertWindowsDelayLoadDlls = assertWindowsDelayLoadDlls;
module.exports.assertStartupUrlDependencies = assertStartupUrlDependencies;
module.exports.getMacExtraResourceBinariesForSigning = getMacExtraResourceBinariesForSigning;
module.exports.assertNoDuplicateResourcesInAsar = assertNoDuplicateResourcesInAsar;
module.exports.pruneSimpleRuntimeDocs = pruneSimpleRuntimeDocs;
module.exports.deduplicateBundledOixAliasBinary = deduplicateBundledOixAliasBinary;
module.exports.pruneUnpackedForeignOnnxBinaries = pruneUnpackedForeignOnnxBinaries;
