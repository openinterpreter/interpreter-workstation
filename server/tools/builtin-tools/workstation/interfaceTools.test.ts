import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterfaceTool, openInterfaceTool } from './interfaceTools';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('workspace interface builtin tools', () => {
  test('interpreter_create_interface scaffolds an isolated project under .interpreter/interfaces/<slug>', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'iface-tools-')));
    createdDirs.push(workspace);

    const res = await createInterfaceTool.handler({
      name: 'Image Quadrant Viewer',
      workspace_path: workspace,
      open: false,
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as { text: string }).text);
    expect(payload.name).toBe('Image Quadrant Viewer');
    expect(payload.slug).toBe('image-quadrant-viewer');
    expect(payload.project_path).toBe(join(workspace, '.interpreter', 'interfaces', 'image-quadrant-viewer'));
    expect(existsSync(payload.skill_path)).toBe(true);
    expect(existsSync(payload.agents_path)).toBe(true);
    expect(payload.opened).toBe(false);
    expect(payload.fullscreen).toBe(false);
  });

  test('interpreter_open_interface validates non-existent paths cleanly', async () => {
    const missing = join(tmpdir(), 'definitely-missing-interface-path');
    const res = await openInterfaceTool.handler({ project_path: missing });
    expect(res.isError).toBe(true);
  });

  test('interpreter_open_interface accepts a scaffolded workspace interface', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'iface-open-')));
    createdDirs.push(workspace);

    const created = await createInterfaceTool.handler({
      name: 'Pipeline Metrics',
      workspace_path: workspace,
      open: false,
    });
    const createdPayload = JSON.parse((created.content[0] as { text: string }).text);

    const opened = await openInterfaceTool.handler({
      project_path: createdPayload.project_path,
      fullscreen: true,
    });

    expect(opened.isError).toBe(false);
    const openedPayload = JSON.parse((opened.content[0] as { text: string }).text);
    expect(openedPayload.project_path).toBe(createdPayload.project_path);
    expect(openedPayload.label).toBe('Pipeline Metrics');
    expect(openedPayload.fullscreen).toBe(true);
    expect(openedPayload.opened).toBe(true);
  });
});
