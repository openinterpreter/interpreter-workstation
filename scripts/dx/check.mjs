import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const gitRaw = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20 });
const git = (...args) => gitRaw(...args).trimEnd();
const posix = path.posix;
const isSource = /^(?:electron|preload|src)\/.*\.[cm]?[jt]sx?$/;
const isTest = /(?:^|\/)(?:__tests__|test-fixtures)\/|\.(?:test|spec)\.[^.]+$/;
const hostModules = new Set(['src/lib/codex/app-server-client.ts']);
const hookModule = /^src\/hooks\/use[A-Z-][^/]*\.[jt]sx?$/;

function diffHunks(diff) {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, oldStart, oldCount = '1', newStart, newCount = '1']) => ({
      oldStart: Number(oldStart), oldCount: Number(oldCount),
      newStart: Number(newStart), newCount: Number(newCount),
    }));
}

function addedSides(hunks) {
  return hunks.filter(({ newCount }) => newCount)
    .map(({ newStart, newCount }) => [newStart, newStart + newCount - 1]);
}

export function addedRanges(diff) {
  return addedSides(diffHunks(diff));
}

// Project the surviving endpoints of an old finding onto the new file.
function projectSpan(first, last, hunks) {
  let projectedFirst;
  let projectedLast;
  let delta = 0;
  let cursor = first;
  for (const { oldStart, oldCount, newCount } of hunks) {
    const before = oldStart - (oldCount ? 1 : 0);
    if (before >= last) break;
    if (cursor <= before) {
      projectedFirst ??= cursor + delta;
      projectedLast = before + delta;
    }
    cursor = Math.max(cursor, before + oldCount + 1);
    delta += newCount - oldCount;
  }
  if (cursor <= last) {
    projectedFirst ??= cursor + delta;
    projectedLast = last + delta;
  }
  return [projectedFirst, projectedLast];
}

function layer(file) {
  if (file === 'electron/preload.ts' || file === 'electron/preload' || /^(?:electron\/)?preload\//.test(file)) return 'preload';
  if (/^electron\//.test(file) || hostModules.has(file)) return 'main';
  if (/^src\//.test(file)) return 'renderer';
}

function importViolation(file, specifier) {
  const current = layer(file);
  const resolved = specifier.startsWith('@/') ? 'src/' + specifier.slice(2)
    : specifier.startsWith('.') ? posix.normalize(posix.join(posix.dirname(file), specifier))
    : '';
  const target = hostModules.has(resolved + '.ts') ? 'main' : layer(resolved);
  if ((current === 'main' && target === 'preload') ||
      (current === 'preload' && target === 'renderer') ||
      (current === 'renderer' && (target === 'main' || target === 'preload' || /^server\//.test(resolved)))) {
    return `Do not import ${target} implementation from ${current}.`;
  }
  if (current === 'renderer' && /^(?:(?:node:)?(?:path|fs)(?:\/.*)?|path-browserify|pathe)$/.test(specifier)) {
    return 'Keep host paths and filesystem operations behind src/ipc.ts.';
  }
}

function collect(file, source) {
  if (!isSource.test(file)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  const namedEffects = new Set();
  const reactObjects = new Set();
  const boundary = !isTest.test(file);
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== 'react' || statement.importClause?.isTypeOnly) continue;
    const clause = statement.importClause;
    if (clause?.name) reactObjects.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) reactObjects.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const entry of bindings.elements) {
        if (!entry.isTypeOnly && (entry.propertyName ?? entry.name).text === 'useEffect') namedEffects.add(entry.name.text);
      }
    }
  }
  const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  function report(start, end, message) {
    const first = line(start);
    const last = line(Math.max(start, end - 1));
    findings.push({ first, last, message });
  }
  const property = (node) => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text : undefined;
  const isTypedOnly = (n) => n.isTypeOnly || n.importClause?.isTypeOnly ||
    (n.importClause && !n.importClause.name && n.importClause.namedBindings &&
      ts.isNamedImports(n.importClause.namedBindings) &&
      n.importClause.namedBindings.elements.length > 0 &&
      n.importClause.namedBindings.elements.every((e) => e.isTypeOnly)) ||
    (n.exportClause && ts.isNamedExports(n.exportClause) && n.exportClause.elements.length > 0 &&
      n.exportClause.elements.every((e) => e.isTypeOnly));
  function checkImport(specifier, start) {
    if (!boundary || !specifier || !ts.isStringLiteralLike(specifier)) return;
    const message = importViolation(file, specifier.text);
    if (message) report(start, specifier.end, message);
  }
  function comments(ranges) {
    for (const { pos, end } of ranges ?? []) {
      const comment = source.slice(pos, end);
      for (const match of comment.matchAll(/@ts-ignore\b|\beslint-disable(?:-next-line|-line)?\b/g)) {
        const start = pos + match.index;
        report(start, start + match[0].length, `Do not add ${match[0]} suppressions.`);
      }
    }
  }
  function visit(node) {
    comments(ts.getLeadingCommentRanges(source, node.pos));
    comments(ts.getTrailingCommentRanges(source, node.end));
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (!isTypedOnly(node)) checkImport(node.moduleSpecifier, node.getStart(sf));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (!node.isTypeOnly) checkImport(node.moduleReference.expression, node.getStart(sf));
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        checkImport(node.arguments[0], callee.getStart(sf));
      }
      if (!hookModule.test(file) &&
          ((ts.isIdentifier(callee) && namedEffects.has(callee.text)) ||
           (property(callee) === 'useEffect' && ts.isIdentifier(callee.expression) && reactObjects.has(callee.expression.text)))) {
        report(callee.getStart(sf), callee.end, 'Put raw React useEffect in an approved src/hooks/use… module.');
      }
    }
    if (ts.isAsExpression(node)) {
      let type = node.type;
      while (ts.isParenthesizedTypeNode(type)) type = type.type;
      if (type.kind === ts.SyntaxKind.AnyKeyword) {
        const as = node.getChildren(sf).find((child) => child.kind === ts.SyntaxKind.AsKeyword);
        report(as?.getStart(sf) ?? node.type.getStart(sf), node.type.end, 'Do not add an as any cast.');
      }
    }
    if (boundary && layer(file) === 'renderer' && file !== 'src/ipc.ts' && property(node) === 'electron' &&
        ts.isIdentifier(node.expression) && ['window', 'globalThis'].includes(node.expression.text)) {
      report(node.getStart(sf), node.end, 'Use src/ipc.ts instead of calling the preload bridge directly.');
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return findings;
}

function selectFindings(findings, changed, existing) {
  const selected = new Map();
  for (const { first, last, message } of findings) {
    const range = changed.find(([lo, hi]) => lo <= last && hi >= first);
    if (!range && (!existing || existing.has(JSON.stringify([first, last, message])))) continue;
    const line = range ? Math.max(first, range[0]) : first;
    selected.set(JSON.stringify([line, message]), { line, message });
  }
  return [...selected.values()].sort((a, b) => a.line - b.line);
}

export function inspect(file, source, changed) {
  return selectFindings(collect(file, source), changed);
}

export function inspectDiff(file, source, diff, readBefore) {
  const hunks = diffHunks(diff);
  // A removed line can alter surviving syntax, even with no added lines.
  // Keep the ratchet narrow by excluding findings already present before.
  const existing = hunks.some(({ newCount }) => !newCount)
    ? new Set(collect(file, readBefore()).map(({ first, last, message }) =>
      JSON.stringify([...projectSpan(first, last, hunks), message])))
    : undefined;
  return selectFindings(collect(file, source), addedSides(hunks), existing);
}

function run(base) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '')) throw new Error('Expected an exact 40-character base SHA.');
  const fork = git('merge-base', base, 'HEAD');
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const files = git(...args, '--name-only', '-z', '--diff-filter=AM', fork, 'HEAD', '--', 'electron/', 'preload/', 'src/')
    .split('\0').filter((file) => isSource.test(file));
  const violations = [];
  for (const file of files) {
    const diff = git(...args, '--unified=0', fork, 'HEAD', '--', file);
    const source = gitRaw('show', `HEAD:${file}`);
    for (const { line, message } of inspectDiff(file, source, diff, () => gitRaw('show', `${fork}:${file}`))) {
      violations.push(`${file}:${line}: ${message}`);
    }
  }
  if (violations.length) console.error(violations.join('\n'));
  const config = fileURLToPath(new URL('./oxlint.json', import.meta.url));
  const bin = fileURLToPath(new URL('./node_modules/.bin/oxlint', import.meta.url));
  let lintFailed = false;
  for (let i = 0; i < files.length; i += 100) {
    const result = spawnSync(bin, ['--config', config, '--', ...files.slice(i, i + 100)], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) lintFailed = true;
  }
  console.log(`DX: checked ${files.length} changed source files against ${fork}.`);
  return violations.length || lintFailed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv[2]);
}
