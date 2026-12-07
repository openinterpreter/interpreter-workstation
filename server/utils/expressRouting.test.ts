import { afterAll, describe, expect, test } from 'bun:test';
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { defaultEmptyBody, jsonErrorHandler, sendResolvedFile, wildcardTail } from './expressRouting';

const sandbox = mkdtempSync(path.join(tmpdir(), 'express-routing-'));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

describe('wildcardTail', () => {
  test('joins path-to-regexp 8 segments once and maps an empty tail to ""', () => {
    expect(wildcardTail(undefined)).toBe('');
    expect(wildcardTail(['a', 'b'])).toBe('a/b');
    expect(wildcardTail(['a/b', 'c'])).toBe('a/b/c');
    expect(wildcardTail(['a', '', 'b'])).toBe('a//b');
    expect(wildcardTail(['%2e%2e'])).toBe('%2e%2e');
  });
});

describe('defaultEmptyBody', () => {
  const app = express();
  app.use(express.json());
  app.use(defaultEmptyBody);
  app.all('/body', (req, res) => res.json({ type: typeof req.body, body: req.body }));

  test('a request without a JSON body sees {} as under body-parser 1', async () => {
    for (const res of [
      await request(app).post('/body'),
      await request(app).get('/body'),
      await request(app).post('/body').set('content-type', 'text/plain').send('x'),
    ]) {
      expect(res.body).toEqual({ type: 'object', body: {} });
    }
  });

  test('a parsed JSON body is untouched', async () => {
    const res = await request(app).post('/body').send({ a: 1 });
    expect(res.body).toEqual({ type: 'object', body: { a: 1 } });
  });
});

describe('sendResolvedFile', () => {
  const dotRoot = path.join(sandbox, '.dot-dir', 'assets');
  mkdirSync(dotRoot, { recursive: true });
  writeFileSync(path.join(dotRoot, 'a b%20#.bin'), 'served');
  writeFileSync(path.join(dotRoot, '.secret'), 'dotfile');
  const app = express();
  app.get('/file', (req, res) => sendResolvedFile(res, String(req.query.p), (error) => {
    if (error && !res.headersSent) res.status(599).json({ status: (error as { status?: number }).status });
  }));

  test('serves a file below a dot-directory, as Express 4 did', async () => {
    const res = await request(app).get('/file').query({ p: path.join(dotRoot, 'a b%20#.bin') });
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).toString()).toBe('served');
  });

  test('still refuses a dot-file basename', async () => {
    const res = await request(app).get('/file').query({ p: path.join(dotRoot, '.secret') });
    expect(res.body.status).toBe(404);
  });

  test('a non-normalised path keeps send refusing it', async () => {
    const res = await request(app).get('/file').query({ p: `${dotRoot}/../assets/a b%20#.bin` });
    expect(res.status).not.toBe(200);
  });
});

describe('jsonErrorHandler', () => {
  const app = express();
  app.get('/async', async () => { throw new Error('secret detail at /home/user/file.ts:1'); });
  app.get('/bad', (_req, _res, next) => next(Object.assign(new Error('Bad thing'), { status: 400, expose: true })));
  app.get('/teapot', (_req, _res, next) => next(Object.assign(new Error('hidden'), { status: 418 })));
  app.use(jsonErrorHandler);

  test('a rejected async handler answers 500 without message or stack', async () => {
    const res = await request(app).get('/async');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal Server Error' });
    expect(res.text).not.toContain('secret detail');
    expect(res.text).not.toContain('.ts:');
  });

  test('client errors keep their status; only exposed messages are returned', async () => {
    expect((await request(app).get('/bad')).body).toEqual({ error: 'Bad thing' });
    const teapot = await request(app).get('/teapot');
    expect(teapot.status).toBe(418);
    expect(teapot.body).toEqual({ error: "I'm a Teapot" });
  });
});
