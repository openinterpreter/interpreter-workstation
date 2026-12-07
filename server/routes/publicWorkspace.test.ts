import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import router from './publicWorkspace';
import { useExpress4QueryParser } from '../utils/expressRouting';

let root = '';
const previousRoot = process.env.INTERPRETER_PUBLIC_WORKSPACE_ROOT;
const previousToken = process.env.INTERPRETER_PUBLIC_THREAD_TOKEN;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'public-workspace-route-'));
  await mkdir(path.join(root, 'papers'));
  await writeFile(path.join(root, 'manifest.json'), '{"count":0}\n');
  process.env.INTERPRETER_PUBLIC_WORKSPACE_ROOT = root;
  process.env.INTERPRETER_PUBLIC_THREAD_TOKEN = 'test-token';
});

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.INTERPRETER_PUBLIC_WORKSPACE_ROOT;
  else process.env.INTERPRETER_PUBLIC_WORKSPACE_ROOT = previousRoot;
  if (previousToken === undefined) delete process.env.INTERPRETER_PUBLIC_THREAD_TOKEN;
  else process.env.INTERPRETER_PUBLIC_THREAD_TOKEN = previousToken;
});

function app() {
  const server = useExpress4QueryParser(express());
  server.use('/', router);
  return server;
}

describe('public workspace routes', () => {
  test('requires the server-side bearer credential', async () => {
    const response = await request(app()).get('/');
    expect(response.status).toBe(401);
  });

  test('lists only relative public entries', async () => {
    const response = await request(app()).get('/').set('Authorization', 'Bearer test-token');
    expect(response.status).toBe(200);
    expect(response.body.capabilities).toEqual(['browse', 'read']);
    expect(response.body.entries.map((entry: { path: string }) => entry.path)).toEqual(['papers', 'manifest.json']);
    expect(JSON.stringify(response.body)).not.toContain(root);
  });

  test('serves allowlisted files inline and rejects traversal', async () => {
    const fileResponse = await request(app())
      .get('/file?path=manifest.json')
      .set('Authorization', 'Bearer test-token');
    expect(fileResponse.status).toBe(200);
    expect(fileResponse.headers['content-type']).toContain('application/json');
    expect(fileResponse.headers['x-content-type-options']).toBe('nosniff');

    const traversalResponse = await request(app())
      .get('/file?path=..%2Fsecret.txt')
      .set('Authorization', 'Bearer test-token');
    expect(traversalResponse.status).toBe(400);
    expect(JSON.stringify(traversalResponse.body)).not.toContain(root);
  });

  describe('dot-files and dot-directories are never listed or served', () => {
    const auth = (r: request.Test) => r.set('Authorization', 'Bearer test-token');
    beforeEach(async () => {
      await writeFile(path.join(root, '.env'), 'SECRET=1');
      await mkdir(path.join(root, '.git'));
      await writeFile(path.join(root, '.git', 'config'), 'git-secret');
      await mkdir(path.join(root, 'a', '.ssh'), { recursive: true });
      await writeFile(path.join(root, 'a', '.ssh', 'id'), 'key-secret');
      await mkdir(path.join(root, '.hid'));
      await writeFile(path.join(root, '.hid', 'ok.txt'), 'hidden-dir-file');
      await writeFile(path.join(root, 'papers', 'paper.txt'), 'public-paper');
      await symlink(path.join(root, '.git'), path.join(root, 'papers', 'git-link'));
    });

    test('refuses every path with a dot-segment as not found', async () => {
      for (const target of ['.env', '.git/config', 'a/.ssh/id', '.hid/ok.txt', 'papers/../.env', 'papers/git-link/config']) {
        const response = await auth(request(app()).get('/file').query({ path: target }));
        expect(response.status).toBe(404);
        expect(response.text).not.toMatch(/SECRET|git-secret|key-secret|hidden-dir-file/);
      }
      const listing = await auth(request(app()).get('/').query({ path: '.git' }));
      expect(listing.status).toBe(404);
    });

    test('a normal nested file is served', async () => {
      const response = await auth(request(app()).get('/file').query({ path: 'papers/paper.txt' }));
      expect(response.status).toBe(200);
      expect(response.text).toBe('public-paper');
    });

    test('listings omit dot entries', async () => {
      const top = await auth(request(app()).get('/'));
      expect(top.body.entries.map((entry: { name: string }) => entry.name)).toEqual(['a', 'papers', 'manifest.json']);
      const nested = await auth(request(app()).get('/').query({ path: 'a' }));
      expect(nested.body.entries).toEqual([]);
    });

    test('a publication root below a dot-directory still serves', async () => {
      const dotted = path.join(root, '.publish', 'site');
      await mkdir(dotted, { recursive: true });
      await writeFile(path.join(dotted, 'index.txt'), 'published');
      process.env.INTERPRETER_PUBLIC_WORKSPACE_ROOT = dotted;
      const response = await auth(request(app()).get('/file').query({ path: 'index.txt' }));
      expect(response.status).toBe(200);
      expect(response.text).toBe('published');
    });
  });
});
