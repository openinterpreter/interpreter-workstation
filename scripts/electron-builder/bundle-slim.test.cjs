const assert = require('node:assert/strict');
const {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  assertNoDuplicateResourcesInAsar,
  deduplicateBundledOixAliasBinary,
  getMacExtraResourceBinariesForSigning,
  pruneUnpackedForeignOnnxBinaries,
} = require('./afterPack.cjs');

test('rejects duplicate extraResource payloads and source maps inside app.asar', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bundle-slim-asar-'));
  try {
    writeFileSync(path.join(dir, 'app.asar'), 'fixture');
    assert.doesNotThrow(() =>
      assertNoDuplicateResourcesInAsar(dir, () => [
        '/package.json',
        '/dist/index.html',
        '/dist-electron/electron/main.cjs',
        '/resources/icons/app.png',
        '/resources/oo-editors-shims/node_modules/@sentry/node/package.json',
      ]),
    );
    for (const forbidden of [
      '/resources/oix/darwin-arm64/bin/interpreter',
      '/resources/pdfcpu/darwin-arm64/pdfcpu',
      '/resources/smart-turn/smart-turn-v3.2-cpu.onnx',
      '/resources/js-repl-runtime/kernel/kernel.cjs',
      '/dist-electron/electron/main.cjs.map',
      '/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs.map',
    ]) {
      assert.throws(
        () => assertNoDuplicateResourcesInAsar(dir, () => ['/package.json', forbidden]),
        /leaked into app\.asar/,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deduplicates identical POSIX oix/bin/i into a relative symlink and skips signing the symlink twice', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bundle-slim-oix-'));
  try {
    const binDir = path.join(dir, 'oix', 'bin');
    mkdirSync(binDir, { recursive: true });
    const interpreterPath = path.join(binDir, 'interpreter');
    const aliasPath = path.join(binDir, 'i');
    const payload = Buffer.from('identical-oix-mach-o-binary-payload');
    writeFileSync(interpreterPath, payload);
    writeFileSync(aliasPath, payload);

    assert.equal(deduplicateBundledOixAliasBinary(dir, true), false);
    assert.equal(lstatSync(aliasPath).isSymbolicLink(), false);

    assert.equal(deduplicateBundledOixAliasBinary(dir, false), true);
    assert.equal(lstatSync(aliasPath).isSymbolicLink(), true);
    assert.equal(readlinkSync(aliasPath), 'interpreter');
    assert.equal(statSync(aliasPath).size, payload.length);

    const signTargets = getMacExtraResourceBinariesForSigning(dir);
    assert.deepEqual(signTargets, [interpreterPath]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prunes foreign OS and architecture directories from unpacked onnxruntime-node', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bundle-slim-onnx-'));
  try {
    const napiRoot = path.join(
      dir,
      'node_modules',
      '.pnpm',
      'onnxruntime-node@1.31.1',
      'node_modules',
      'onnxruntime-node',
      'bin',
      'napi-v6',
    );
    for (const target of [
      ['darwin', 'arm64', 'libonnxruntime.dylib'],
      ['darwin', 'x64', 'libonnxruntime.dylib'],
      ['linux', 'x64', 'libonnxruntime.so'],
      ['linux', 'arm64', 'libonnxruntime.so'],
      ['win32', 'x64', 'onnxruntime.dll'],
    ]) {
      const targetDir = path.join(napiRoot, target[0], target[1]);
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(path.join(targetDir, target[2]), 'binary');
    }

    const removed = pruneUnpackedForeignOnnxBinaries(dir, 'darwin', 'arm64');
    assert.equal(removed, 3);
    assert.equal(existsSync(path.join(napiRoot, 'darwin', 'arm64', 'libonnxruntime.dylib')), true);
    assert.equal(existsSync(path.join(napiRoot, 'darwin', 'x64')), false);
    assert.equal(existsSync(path.join(napiRoot, 'linux')), false);
    assert.equal(existsSync(path.join(napiRoot, 'win32')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('electron-builder configuration excludes duplicate extraResources, sourcemaps, and declaration files from app.asar', () => {
  const root = path.resolve(__dirname, '../..');
  const config = readFileSync(path.join(root, 'electron-builder.yml'), 'utf8');
  for (const requiredPattern of [
    '"!resources/oix/**"',
    '"!resources/pdfcpu/**"',
    '"!resources/smart-turn/**"',
    '"!resources/js-repl-runtime/**"',
    '"!**/*.map"',
    '"!**/*.d.ts"',
    '"!node_modules/@openai/agents-realtime/**"',
  ]) {
    assert.ok(config.includes(requiredPattern), `electron-builder.yml missing ${requiredPattern}`);
  }

  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const removedPkg of [
    '@openai/agents',
    '@sentry/electron',
    '@sentry/node',
    '@sentry/vite-plugin',
    '@sentry/cli',
    'exceljs',
    'electron-context-menu',
    'ajv-formats',
    'react-resizable-panels',
    'tailwindcss-animate',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(allDeps, removedPkg),
      false,
      `package.json should not include removed dependency ${removedPkg}`,
    );
  }
  assert.equal(
    Object.prototype.hasOwnProperty.call(pkg.dependencies ?? {}, '@tailwindcss/vite'),
    false,
    '@tailwindcss/vite belongs in devDependencies so build-only native CSS compilers are not unpacked into app.asar.unpacked',
  );
  assert.equal(
    existsSync(path.join(root, 'public', 'video-thumbnail.png')),
    false,
    'unreferenced 7.5 MB public/video-thumbnail.png should stay removed',
  );
});
