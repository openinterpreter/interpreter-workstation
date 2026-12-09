import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addedRanges, inspect, inspectDiff } from './check.mjs';

test('isolates added sides, including single-line and deletion-only hunks', () => {
  assert.deepEqual(addedRanges('@@ -1,0 +2,2 @@\n+a\n+b\n@@ -7 +9,0 @@\n-a\n@@ -12 +13 @@ f'), [[2, 3], [13, 13]]);
});

test('a deletion-only hunk can turn an inline type import into a runtime import', () => {
  const before = [
    'import {',
    '  type',
    '    Host,',
    '} from "../../electron/main";',
  ].join('\n');
  const after = before.replace('  type\n', '');
  const diff = '@@ -2 +1,0 @@\n-  type';
  assert.deepEqual(inspectDiff('src/components/Foo.tsx', after, diff, () => before), [
    { line: 1, message: 'Do not import main implementation from renderer.' },
  ]);
});

test('pure cleanup does not flag existing findings inside or outside a deletion', () => {
  const before = [
    '// outdated header',
    'import {',
    '  // obsolete comment',
    '  Host,',
    '} from "../../electron/main";',
    'import fs from "node:fs";',
  ].join('\n');
  const after = before.replace('// outdated header\n', '').replace('  // obsolete comment\n', '');
  const diff = '@@ -1 +0,0 @@\n-// outdated header\n@@ -3 +1,0 @@\n-  // obsolete comment';
  assert.deepEqual(inspectDiff('src/components/Foo.tsx', after, diff, () => before), []);
});

test('mixed diffs retain added-line enforcement and compensate for shifted old findings', () => {
  const before = '// old\n\nimport fs from "node:fs";\n';
  const after = 'const one = 1;\nconst two = 2;\n\nimport fs from "node:fs";\nconst bad = one as any;\n';
  const diff = '@@ -1 +0,0 @@\n-// old\n@@ -1,0 +1,2 @@\n+const one = 1;\n+const two = 2;'
    + '\n@@ -3,0 +5 @@\n+const bad = one as any;';
  assert.deepEqual(inspectDiff('src/components/Foo.tsx', after, diff, () => before), [
    { line: 5, message: 'Do not add an as any cast.' },
  ]);
});

test('runtime boundaries, including a split import and direct bridge calls', () => {
  const source = [
    'import type { A } from "../../electron/main";',
    'import { type B } from "../../electron/main";',
    'import { value }',
    '  from "../../electron/main";',
    'import { join } from "node:path/posix";',
    'import { oldHost } from "node:fs";',
    'globalThis["electron"].choosePath();',
    'const existing = import("../../electron/preload");',
    'import { choose } from "@/ipc";',
    'require("@/lib/codex/app-server-client");',
  ].join('\n');
  assert.deepEqual(inspect('src/components/Foo.tsx', source, [[1, 5], [7, 7], [9, 10]])
    .map(({ line }) => line), [3, 5, 7, 10]);
  assert.equal(inspect('src/ipc.ts', 'window.electron.choosePath()', [[1, 1]]).length, 0);
  assert.equal(inspect('electron/main.ts', 'import "./preload"', [[1, 1]]).length, 1);
  assert.equal(inspect('electron/preload.ts', 'export { a } from "../src/ipc"', [[1, 1]]).length, 1);
  assert.equal(inspect('src/lib/codex/app-server-client.ts', 'import path from "node:path"', [[1, 1]]).length, 0);
});

test('detects raw React aliases and permits approved hook modules', () => {
  const source = [
    'import React, { useEffect as watch } from "react";',
    'import * as R from "react";',
    'watch(() => {}, []);',
    'React.useEffect(() => {}, []);',
    'R["useEffect"](() => {}, []);',
    'const other = { useEffect() {} };',
    'other.useEffect();',
  ].join('\n');
  assert.deepEqual(inspect('src/Panel.tsx', source, [[3, 7]]).map(({ line }) => line), [3, 4, 5]);
  assert.deepEqual(inspect('src/hooks/use-panel.ts', source, [[3, 7]]), []);
  assert.deepEqual(inspect('src/Panel.tsx', source, [[4, 4]]).map(({ line }) => line), [4]);
});

test('ignores unchanged casts and string or template lookalikes', () => {
  const source = [
    'const previous = x as any;',
    'const current = x as',
    '  (any);',
    '// @ts-ignore',
    'const typed = x as unknown;',
    'const label = "// eslint-disable";',
    'const template = `abc',
    '  // @ts-ignore`;',
    '/* eslint-disable-next-line */',
    'const next = a; // eslint-disable-line',
  ].join('\n');
  assert.deepEqual(inspect('electron/main.ts', source, [[3, 10]]).map(({ line }) => line), [3, 4, 9, 10]);
});

test('fixtures can exercise host APIs but cannot add new suppressions', () => {
  const source = ['import fs from "node:fs";', 'const bad = a as any;', '// @ts-ignore'].join('\n');
  assert.deepEqual(inspect('src/lib/test-fixtures/foo.ts', source, [[1, 3]]).map(({ line }) => line), [2, 3]);
});
