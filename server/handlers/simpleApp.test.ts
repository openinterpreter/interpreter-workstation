import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearConfigCache, setInterpreterHomeDir } from '../configStore';
import { createSimpleProject } from '../simpleProjects';
import {
  readSimpleAppState,
  readSimpleAppUiState,
  renameSimpleAppTempWithRetry,
  resolveSimpleAppFile,
  seedSimpleApp,
  writeIfMissing,
  updateSimpleAppState,
  writeSimpleAppState,
  writeSimpleAppUiState,
} from './simpleApp';

describe('Windows project-state writes', () => {
  test('retries a temporary sharing denial without discarding the target', async () => {
    let attempts = 0;
    const waits: number[] = [];
    await renameSimpleAppTempWithRetry('staged', 'last-good', async (source, target) => {
      expect(source).toBe('staged');
      expect(target).toBe('last-good');
      if (++attempts < 3) throw Object.assign(new Error('temporarily locked'), { code: 'EPERM' });
    }, 'win32', async (ms) => { waits.push(ms); });
    expect(attempts).toBe(3);
    expect(waits).toEqual([20, 40]);
  });

  test('fails closed after bounded Windows retries', async () => {
    const locked = Object.assign(new Error('still locked'), { code: 'EACCES' });
    let attempts = 0;
    await expect(renameSimpleAppTempWithRetry('staged', 'last-good', async () => {
      attempts++;
      throw locked;
    }, 'win32', async () => {})).rejects.toBe(locked);
    expect(attempts).toBe(8);
  });
});

describe('atomic Simple source defaults', () => {
  test('does not finish a delayed default over generated source during first scaffold', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'interpreter-simple-seed-race-')));
    const target = join(root, 'App.jsx');
    let release!: () => void;
    let reached!: () => void;
    const reachedPublish = new Promise<void>((resolve) => { reached = resolve; });
    const allowPublish = new Promise<void>((resolve) => { release = resolve; });
    try {
      const seeding = writeIfMissing(target, 'default scaffold', async (from, to) => {
        reached();
        await allowPublish;
        await link(from, to);
      });
      await reachedPublish;
      // The complete default exists only in its private temp file. A user
      // write during that delay wins the destination without a truncated view.
      writeFileSync(target, 'generated Save task form', { mode: 0o600 });
      release();
      await seeding;
      expect(readFileSync(target, 'utf8')).toBe('generated Save task form');
      expect(readdirSync(root)).toEqual(['App.jsx']);
      if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);
    } finally {
      release?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('publishes one complete default to concurrent first readers', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'interpreter-simple-seed-once-')));
    const target = join(root, 'App.jsx');
    try {
      await Promise.all([
        writeIfMissing(target, 'one complete default'),
        writeIfMissing(target, 'another default'),
      ]);
      expect(['one complete default', 'another default']).toContain(readFileSync(target, 'utf8'));
      expect(readdirSync(root)).toEqual(['App.jsx']);
      if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('durable Simple application state', () => {
  let temp: string;
  let projectPath: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'interpreter-simple-state-')));
    originalHome = process.env.HOME;
    process.env.HOME = temp;
    setInterpreterHomeDir(join(temp, 'config'));
    projectPath = join(temp, 'Interface');
    mkdirSync(projectPath);
    await createSimpleProject(projectPath);
    await seedSimpleApp();
  });

  afterEach(() => {
    setInterpreterHomeDir(null);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    clearConfigCache();
    rmSync(temp, { recursive: true, force: true });
  });

  test('serializes concurrent domain-state updates to the project directory', async () => {
    await writeSimpleAppState({ notes: 'first' });
    await Promise.all([
      updateSimpleAppState('notes', 'draft'),
      updateSimpleAppState('filters', { open: true }),
      updateSimpleAppState('count', 2),
    ]);

    expect(await readSimpleAppState()).toEqual({ notes: 'draft', filters: { open: true }, count: 2 });
    expect(JSON.parse(readFileSync(join(projectPath, '.interpreter', 'state.json'), 'utf8'))).toEqual({
      notes: 'draft', filters: { open: true }, count: 2,
    });
  });

  test('persists form values, selection, focus, and scroll separately from source edits', async () => {
    const uiState = {
      controls: { notes: { value: 'typing now', selectionStart: 10, selectionEnd: 10 } },
      scroll: { x: 0, y: 180 },
      active: 'notes',
    };
    await writeSimpleAppUiState(uiState);
    writeFileSync(join(projectPath, 'src', 'App.jsx'), 'export default function App(){ return <img alt="new image" />; }');

    expect(await readSimpleAppUiState()).toEqual(uiState);
    expect(JSON.parse(readFileSync(join(projectPath, '.interpreter', 'ui-state.json'), 'utf8'))).toEqual(uiState);
  });

  test('resolves project files inside the application directory', async () => {
    expect((await resolveSimpleAppFile('.')).directory).toBe(true);
    expect((await resolveSimpleAppFile('src/App.jsx')).name).toBe('App.jsx');
  });
});
