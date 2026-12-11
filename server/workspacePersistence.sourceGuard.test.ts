import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAppSourceOrBundlePath } from './workspacePersistence';
import { createWorkspaceInterfaceProject } from './simpleProjects';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('workspace source protection', () => {
  test('identifies Workstation app source directory and descendants as unsafe workspace roots', () => {
    const appRoot = realpathSync(join(import.meta.dirname, '..'));
    expect(isAppSourceOrBundlePath(appRoot)).toBe(true);
    expect(isAppSourceOrBundlePath(join(appRoot, 'server'))).toBe(true);

    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ws-guard-')));
    createdDirs.push(scratch);
    expect(isAppSourceOrBundlePath(scratch)).toBe(false);
    expect(isAppSourceOrBundlePath(join(homedir(), 'Documents', 'My Workspace'))).toBe(false);
  });

  test('redirects interface scaffolding away from Workstation app source root', async () => {
    const appRoot = realpathSync(join(import.meta.dirname, '..'));
    const project = await createWorkspaceInterfaceProject(appRoot, 'Source Guard Test');
    createdDirs.push(project.path);

    expect(isAppSourceOrBundlePath(project.path)).toBe(false);
    expect(existsSync(join(appRoot, '.interpreter', 'interfaces', 'source-guard-test'))).toBe(false);
    expect(project.path.startsWith(realpathSync(join(homedir(), 'Documents', 'My Workspace')))).toBe(true);
  });
});
