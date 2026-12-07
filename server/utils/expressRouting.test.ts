import { afterAll, describe, expect, test } from 'bun:test';
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { defaultEmptyBody, hasDotSegment, jsonErrorHandler, sendFileUnderRoot, useExpress4QueryParser, wildcardTail } from './expressRouting';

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

describe('hasDotSegment', () => {
  test('flags dot-files and dot-directories at any depth', () => {
    for (const value of ['.env', '.git/config', 'a/.ssh/id', 'a\\.x\\y', '..', './a']) expect(hasDotSegment(value)).toBe(true);
    for (const value of ['a/b.txt', 'a.b/c', 'x..y']) expect(hasDotSegment(value)).toBe(false);
  });
});

describe('sendFileUnderRoot', () => {
  const dotRoot = path.join(sandbox, '.dot-dir', 'assets');
  mkdirSync(path.join(dotRoot, '.inner'), { recursive: true });
  writeFileSync(path.join(dotRoot, 'a b%20#.bin'), 'served');
  writeFileSync(path.join(dotRoot, '.secret'), 'dotfile');
  writeFileSync(path.join(dotRoot, '.inner', 'x.bin'), 'inner');
  writeFileSync(path.join(sandbox, 'outside.bin'), 'outside');
  const app = express();
  app.get('/file', (req, res) => sendFileUnderRoot(res, dotRoot, String(req.query.p), (error) => {
    if (error && !res.headersSent) res.status(599).json({ status: (error as { status?: number }).status });
  }));

  test('serves a file when the root itself is below a dot-directory', async () => {
    const res = await request(app).get('/file').query({ p: path.join(dotRoot, 'a b%20#.bin') });
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).toString()).toBe('served');
  });

  test('denies dot-segments below the root and anything outside it', async () => {
    for (const p of [path.join(dotRoot, '.secret'), path.join(dotRoot, '.inner', 'x.bin')]) {
      expect((await request(app).get('/file').query({ p })).body.status).toBe(403);
    }
    expect((await request(app).get('/file').query({ p: path.join(sandbox, 'outside.bin') })).body.status).toBe(403);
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

describe('useExpress4QueryParser', () => {
  const app = useExpress4QueryParser(express());
  app.get('/q', (req, res) => res.json(req.query));

  test('arrays and nested keys parse as under Express 4 (qs)', async () => {
    expect((await request(app).get('/q?a[]=1&a[]=2')).body).toEqual({ a: ['1', '2'] });
    expect((await request(app).get('/q?a[b]=c')).body).toEqual({ a: { b: 'c' } });
    expect((await request(app).get('/q?a=1&a=2&b=x+y')).body).toEqual({ a: ['1', '2'], b: 'x y' });
  });
});
