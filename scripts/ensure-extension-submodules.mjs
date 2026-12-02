import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = 'apps/interpreter-extension';

export function ensureExtensionSubmodules({ cwd = root, exec = execFileSync } = {}) {
  const status = () => exec('git', ['submodule', 'status', '--recursive', target], {
    cwd, encoding: 'utf8', timeout: 30_000,
  });
  const inspect = (output) => {
    const lines = output.split('\n').filter(Boolean);
    if (lines.length === 0) throw new Error('Extension submodule status is empty.');
    if (lines.some((line) => line[0] === '+' || line[0] === 'U')) {
      throw new Error('Extension submodule checkout does not match the pinned revision.');
    }
    if (lines.some((line) => line[0] !== ' ' && line[0] !== '-')) {
      throw new Error('Extension submodule status is invalid.');
    }
    return lines.some((line) => line[0] === '-');
  };

  // actions/checkout already checks these out recursively. Re-running update
  // in every build can hang on network even though the pinned tree is ready.
  if (!inspect(status())) return;
  exec('git', ['submodule', 'update', '--init', '--recursive', target], {
    cwd, stdio: 'inherit', timeout: 180_000,
  });
  if (inspect(status())) throw new Error('Extension submodule checkout is incomplete.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureExtensionSubmodules();
}
