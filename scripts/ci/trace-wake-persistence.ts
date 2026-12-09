// Bun preload for the Windows wake-custody CI cases only. Preserve the real
// operation and its rejection; emit a fixed stage without paths or payloads.
import { mock } from 'bun:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const real = { ...fs };
const stateName = 'wake-sources.json';
const temporaryState = /^wake-sources\.json\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/iu;
const pendingDirectorySync = new Set<string>();

type Stage = 'lock-owner-sync' | 'temporary-state-sync' | 'rename' | 'directory-open' | 'directory-sync';

async function atStage<T>(stage: Stage, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    console.error(`Wake persistence failure stage: ${stage}`);
    throw error;
  }
}

const open: typeof fs.open = async (file, flags, mode) => {
  const directory = typeof file === 'string' && flags === 'r' &&
    pendingDirectorySync.delete(path.resolve(file));
  const handle = directory
    ? await atStage('directory-open', () => real.open(file, flags, mode))
    : await real.open(file, flags, mode);
  const stage = directory ? 'directory-sync'
    : typeof file !== 'string' ? undefined
      : temporaryState.test(path.basename(file)) ? 'temporary-state-sync'
        : path.basename(file) === 'owner.json' && path.basename(path.dirname(file)) === `${stateName}.owner`
          ? 'lock-owner-sync' : undefined;
  if (stage) {
    const sync = handle.sync.bind(handle);
    handle.sync = () => atStage(stage, sync);
  }
  return handle;
};

const rename: typeof fs.rename = async (before, after) => {
  if (typeof before !== 'string' || typeof after !== 'string' ||
      !temporaryState.test(path.basename(before)) || path.basename(after) !== stateName ||
      path.resolve(path.dirname(before)) !== path.resolve(path.dirname(after))) {
    return real.rename(before, after);
  }
  await atStage('rename', () => real.rename(before, after));
  pendingDirectorySync.add(path.resolve(path.dirname(after)));
};

mock.module('node:fs/promises', () => ({ ...real, open, rename }));
