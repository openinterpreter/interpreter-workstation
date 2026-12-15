import { expect, test } from 'bun:test';
import { resolveBrowserProjectWorkspace } from './workspace';
import { projectFilesWorkspaceCapability } from './workspace';
import { MemoryProjectFiles, OpfsProjectFiles } from './project';

test('browser project directory is checked against the real bound ProjectFiles capability', async () => {
  const calls: string[] = [];
  const host = { workspacePath: 'browser-project:project_a', projectFiles: {
    isDirectory: async (path: string) => { calls.push(path); return true; },
  } };
  expect(await resolveBrowserProjectWorkspace(host, 'browser-project:project_a'))
    .toBe('browser-project:project_a');
  expect(calls).toEqual(['browser-project:project_a']);
  await expect(resolveBrowserProjectWorkspace(host, 'browser-project:other')).rejects.toThrow('does not match');
  await expect(resolveBrowserProjectWorkspace(host, '/tmp/native')).rejects.toThrow('does not match');
  expect(calls).toHaveLength(1);
});

test('missing OPFS project is not silently accepted or redirected to a native folder picker', async () => {
  const host = { workspacePath: 'browser-project:project_a', projectFiles: {
    isDirectory: async () => false,
  } };
  await expect(resolveBrowserProjectWorkspace(host, host.workspacePath)).rejects.toThrow('unavailable');
  await expect(resolveBrowserProjectWorkspace(host, null)).rejects.toThrow('does not match');
});

test('bound ProjectFiles adapter performs real project listing and denies another project', async () => {
  const files = new MemoryProjectFiles();
  let calls = 0;
  const list = files.list.bind(files);
  files.list = async () => { calls++; return list(); };
  const host = { workspacePath: 'browser-project:project_a',
    projectFiles: projectFilesWorkspaceCapability('project_a', files) };
  expect(await resolveBrowserProjectWorkspace(host, host.workspacePath)).toBe(host.workspacePath);
  expect(calls).toBe(1);
  expect(await host.projectFiles.isDirectory('browser-project:another')).toBe(false);
  expect(calls).toBe(1);
  files.list = async () => { throw new Error('Project storage unavailable'); };
  await expect(resolveBrowserProjectWorkspace(host, host.workspacePath)).rejects.toThrow('storage unavailable');
});

test('a store without an ID can only be rebound to its original project', async () => {
  const files = new MemoryProjectFiles();
  const first = projectFilesWorkspaceCapability('a', files);
  await files.write('plan.txt', 'only in A', null);
  expect(() => projectFilesWorkspaceCapability('b', files)).toThrow('Invalid');
  const reopened = projectFilesWorkspaceCapability('a', files);
  for (const binding of [first, reopened]) {
    const view = await binding.inspect!('browser-project:a');
    expect(await view.readText('plan.txt')).toBe('only in A');
  }
  const separate = projectFilesWorkspaceCapability('b', new MemoryProjectFiles());
  expect((await separate.inspect!('browser-project:b')).names).toEqual([]);
});

test('inspection is read-only and refuses foreign paths and unlisted names before reading', async () => {
  const files = new MemoryProjectFiles();
  const inspect = projectFilesWorkspaceCapability('project_a', files).inspect!;
  const view = await inspect('browser-project:project_a');
  expect(view.names).toEqual([]);
  expect('write' in view).toBe(false);
  await files.write('late.txt', 'after listing', null);
  await expect(view.readText('late.txt')).rejects.toThrow('Unknown project file');
  await expect(view.readText('../secret')).rejects.toThrow('Unknown project file');
  files.list = async () => { throw new Error('unreachable'); };
  await expect(inspect('browser-project:b')).rejects.toThrow('mismatch');
  await expect(inspect('/desktop')).rejects.toThrow('mismatch');
  await expect(inspect('browser-project:project_a')).rejects.toThrow('unreachable');
});

test('OPFS identity survives reopening, and cannot be relabelled as a different workspace', async () => {
  // Exercise the production OPFS adapter with directory handles backed by a test-only map.
  const data = new Map<string, string>();
  const directory = {
    async *[Symbol.asyncIterator]() {
      for (const name of data.keys()) yield [name, { kind: 'file' }];
    },
    async getFileHandle(name: string, { create }: { create: boolean }) {
      if (!create && !data.has(name)) throw new DOMException('missing', 'NotFoundError');
      return {
        getFile: async () => ({ size: data.get(name)!.length, text: async () => data.get(name) }),
        createWritable: async () => ({
          write: async (value: string) => { data.set(name, value); },
          close: async () => {},
        }),
      };
    },
  };
  const original = Object.getOwnPropertyDescriptor(navigator, 'storage');
  Object.defineProperty(navigator, 'storage', { configurable: true, value: {
    getDirectory: async () => ({ getDirectoryHandle: async (root: string) => {
      expect(root).toBe('interpreter-projects');
      return { getDirectoryHandle: async (id: string) => {
        expect(id).toBe('opfs_a');
        return directory;
      } };
    } }),
  } });
  try {
    const files = await OpfsProjectFiles.open('opfs_a');
    await files.write('answer.txt', 'first', null);
    expect(() => projectFilesWorkspaceCapability('opfs_b', files)).toThrow('Invalid');
    const reopened = await OpfsProjectFiles.open('opfs_a');
    const inspect = projectFilesWorkspaceCapability('opfs_a', reopened).inspect!;
    const view = await inspect('browser-project:opfs_a');
    expect(view.names).toEqual(['answer.txt']);
    expect(await view.readText('answer.txt')).toBe('first');
    const current = await files.read('answer.txt');
    await files.write('answer.txt', 'second', current!.revision);
    expect(await view.readText('answer.txt')).toBe('second');
  } finally {
    if (original) Object.defineProperty(navigator, 'storage', original);
    else Reflect.deleteProperty(navigator, 'storage');
  }
});
