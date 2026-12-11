import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkspaceInterfaceProject,
  listWorkspaceInterfaceProjects,
  resolveSimpleProjectByPath,
  SIMPLE_PROJECT_METADATA,
} from './simpleProjects';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ws-interface-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace Interface projects', () => {
  test('scaffolds isolated Interface projects inside .interpreter/interfaces with design skill & metadata', async () => {
    const workspace = createTempWorkspace();
    const first = await createWorkspaceInterfaceProject(workspace, 'Image Quadrant');
    const second = await createWorkspaceInterfaceProject(workspace, 'Image Quadrant');

    expect(first.path).toContain(join('.interpreter', 'interfaces', 'image-quadrant'));
    expect(second.path).toContain(join('.interpreter', 'interfaces', 'image-quadrant-2'));
    expect(existsSync(join(first.path, SIMPLE_PROJECT_METADATA))).toBe(true);
    expect(existsSync(join(first.path, '.interpreter', 'skills', 'interface-design', 'SKILL.md'))).toBe(true);

    const pkg = JSON.parse(readFileSync(join(first.path, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@interpreter/interface']).toBe('file:.interpreter/packages/interface');

    const resolved = resolveSimpleProjectByPath(first.path);
    expect(resolved.metadata.id).toBe(first.metadata.id);

    const listed = listWorkspaceInterfaceProjects(workspace);
    expect(listed.map((item) => item.metadata.id)).toContain(first.metadata.id);
    expect(listed.map((item) => item.metadata.id)).toContain(second.metadata.id);
  });
});
