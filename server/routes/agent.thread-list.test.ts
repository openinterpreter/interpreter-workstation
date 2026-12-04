import { describe, expect, test } from 'bun:test';
import express from 'express';
import request from 'supertest';
import { getCodexService, NativeCustodyPhaseError, type NativeThreadListParams } from '../../src/lib/codex/service';
import type { v2 } from '../handlers/codex-generated-types/index';
import agentRouter from './agent';

const app = express();
app.use('/api/agent', agentRouter);
const page = (ids: string[], nextCursor: string | null = null): v2.ThreadListResponse => ({
  data: ids.map((id) => ({ id }) as v2.Thread), nextCursor,
});

describe('thread list HTTP', () => {
  test('passes the native page through on success', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    service.listThreads = async () => ({ data: [], nextCursor: 'opaque-next' });
    try {
      const result = await request(app).get('/api/agent/threads?cursor=opaque-before');
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ data: [], nextCursor: 'opaque-next' });
    } finally { service.listThreads = original; }
  });

  for (const category of ['deadline', 'native_unavailable'] as const) {
    test(`a ${category} native failure returns typed 503, never an empty list`, async () => {
      const service = getCodexService();
      const original = service.listThreads;
      service.listThreads = async () => { throw new NativeCustodyPhaseError('thread_list', category); };
      try {
        const result = await request(app).get('/api/agent/threads');
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
        expect(result.body.data).toBeUndefined();
      } finally { service.listThreads = original; }
    });
  }

  test('unexpected native exception prose is not returned to the caller', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    service.listThreads = async () => { throw new Error('PRIVATE native exception'); };
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
      expect(result.text).not.toContain('PRIVATE');
    } finally { service.listThreads = original; }
  });

  test('sources=subagents lists the parent\'s spawned children through the native parent filter', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const calls: NativeThreadListParams[] = [];
    // Synthetic ids; the hex letter keeps the uppercase refusal meaningful.
    const parent = '0000000a-0000-4000-8000-000000000001';
    // A spawned child as the 0.0.65 runtime stores it: no user event, so an
    // empty preview, and a spawn edge to its parent.
    const child = { id: '0000000b-0000-4000-8000-000000000002', parentThreadId: parent, preview: '',
      source: { subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1,
        agent_path: '/root/example_worker', agent_nickname: 'Example', agent_role: null } } },
      agentNickname: 'Example' } as unknown as v2.Thread;
    // The runtime's unparented list keeps only rows with a preview (state
    // `threads.preview <> ''`, rollout scan `summary.preview.is_some()`), so
    // it never returns a spawned child; only `parentThreadId` reads the edges.
    service.listThreads = async (params) => {
      calls.push(params!);
      if (params?.parentThreadId === parent) return { data: [child], nextCursor: 'next' };
      return params?.sourceKinds?.includes('subAgent') ? page([]) : page(['top']);
    };
    try {
      const result = await request(app).get(`/api/agent/threads?sources=subagents&parent=${parent}&cursor=c1`);
      expect(result.status).toBe(200);
      // Parent identity and spawn source pass through unchanged.
      expect(result.body).toEqual({ data: [child], nextCursor: 'next' });
      expect(calls[0]).toMatchObject({ sourceKinds: ['subAgent', 'subAgentReview', 'subAgentCompact',
        'subAgentThreadSpawn', 'subAgentOther'], parentThreadId: parent, modelProviders: [], archived: false,
        cursor: 'c1', useStateDbOnly: true });
      expect(calls).toHaveLength(1);
      const defaultList = await request(app).get('/api/agent/threads');
      expect(defaultList.body).toEqual({ data: [{ id: 'top' }], nextCursor: null });
      expect(calls[1]!.sourceKinds).toEqual(['vscode', 'appServer']);
      expect(calls[1]!.sourceKinds!.some((kind) => kind.startsWith('subAgent'))).toBe(false);
      expect(calls[1]!.parentThreadId).toBeUndefined();
      const callsBefore = calls.length;
      for (const query of ['sources=all', 'sources=vscode', 'sources=', 'sources=subagents',
        'sources=subagents&parent=', 'sources=subagents&parent=not-a-thread',
        `sources=subagents&parent=${parent.toUpperCase()}`, `parent=${parent}`]) {
        const refused = await request(app).get(`/api/agent/threads?${query}`);
        expect(refused.status).toBe(400);
      }
      expect(calls).toHaveLength(callsBefore);
    } finally { service.listThreads = original; }
  });

  test('DB pages preserve source kinds, providers, sort, archive filter and cursor', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const calls: Array<{ params?: v2.ThreadListParams; deadline?: number }> = [];
    service.listThreads = async (params, deadline) => {
      calls.push({ params, deadline });
      return calls.length === 1 ? page(['first'], 'next-page') : page(['second']);
    };
    try {
      const first = await request(app).get('/api/agent/threads?archived=1');
      const second = await request(app).get('/api/agent/threads?archived=1&cursor=next-page');
      expect(first.status).toBe(200);
      expect(first.body.nextCursor).toBe('next-page');
      expect(second.body.data.map((entry: v2.Thread) => entry.id)).toEqual(['second']);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.params).toEqual({ sortKey: 'updated_at', sourceKinds: ['vscode', 'appServer'],
        modelProviders: [], archived: true, useStateDbOnly: true });
      expect(calls[1]?.params).toEqual({ sortKey: 'updated_at', sourceKinds: ['vscode', 'appServer'],
        modelProviders: [], archived: true, cursor: 'next-page', useStateDbOnly: true });
      expect(calls[0]?.deadline).toBeGreaterThan(0);
    } finally { service.listThreads = original; }
  });

  test('empty first DB page is confirmed empty by exactly one default scan inside the same deadline', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const calls: Array<{ params?: v2.ThreadListParams; deadline?: number }> = [];
    service.listThreads = async (params, deadline) => { calls.push({ params, deadline }); return page([]); };
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(200);
      expect(result.body).toEqual(page([]));
      expect(calls.map(({ params }) => params?.useStateDbOnly)).toEqual([true, undefined]);
      expect(calls[1]?.params).toMatchObject({ sortKey: 'updated_at', archived: false });
      expect(calls[1]?.deadline).toBeGreaterThan(0);
      expect(calls[1]?.deadline).toBeLessThanOrEqual(calls[0]!.deadline!);
    } finally { service.listThreads = original; }
  });

  test('empty DB with nonempty scan returns scanned page and fixed disagreement category', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const warn = console.warn;
    const warnings: unknown[][] = [];
    let calls = 0;
    service.listThreads = async () => ++calls === 1 ? page([]) : page(['found'], 'scan-next');
    console.warn = (...args) => { warnings.push(args); };
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(200);
      expect(result.body).toEqual(page(['found'], 'scan-next'));
      expect(calls).toBe(2);
      expect(warnings).toContainEqual(['[Agent API] Native thread list DB disagreement.', 'db_disagreement']);
    } finally { service.listThreads = original; console.warn = warn; }
  });

  test('empty DB page with cursor returns the scanned page and fixed disagreement category', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const warn = console.warn;
    const warnings: unknown[][] = [];
    const calls: Array<{ params?: v2.ThreadListParams; deadline?: number }> = [];
    service.listThreads = async (params, deadline) => {
      calls.push({ params, deadline });
      return calls.length === 1 ? page([]) : page(['late-found'], 'scan-next');
    };
    console.warn = (...args) => { warnings.push(args); };
    try {
      const result = await request(app).get('/api/agent/threads?cursor=opaque-before&archived=1');
      expect(result.status).toBe(200);
      expect(result.body).toEqual(page(['late-found'], 'scan-next'));
      expect(calls).toHaveLength(2);
      expect(calls.map(({ params }) => params?.useStateDbOnly)).toEqual([true, undefined]);
      expect(calls[1]?.params?.cursor).toBe('opaque-before');
      expect(calls[1]?.params?.archived).toBe(true);
      expect(calls[1]?.deadline).toBeGreaterThan(0);
      expect(calls[1]?.deadline).toBeLessThanOrEqual(calls[0]!.deadline!);
      expect(warnings).toContainEqual(['[Agent API] Native thread list DB disagreement.', 'db_disagreement']);
    } finally { service.listThreads = original; console.warn = warn; }
  });

  for (const failure of [new Error('PRIVATE late scan error'), new NativeCustodyPhaseError('thread_list', 'deadline')]) {
    test(`empty DB page with cursor and scan ${failure instanceof NativeCustodyPhaseError ? 'deadline' : 'error'} returns typed 503`, async () => {
      const service = getCodexService();
      const original = service.listThreads;
      const calls: Array<v2.ThreadListParams | undefined> = [];
      service.listThreads = async (params) => {
        calls.push(params);
        if (calls.length === 1) return page([]);
        throw failure;
      };
      try {
        const result = await request(app).get('/api/agent/threads?cursor=opaque-before');
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
        expect(result.text).not.toContain('PRIVATE');
        expect(calls).toHaveLength(2);
        expect(calls[1]?.cursor).toBe('opaque-before');
      } finally { service.listThreads = original; }
    });
  }

  for (const failure of [new Error('PRIVATE scan error'), new NativeCustodyPhaseError('thread_list', 'deadline')]) {
    test(`empty DB with scan ${failure instanceof NativeCustodyPhaseError ? 'deadline' : 'error'} is typed 503`, async () => {
      const service = getCodexService();
      const original = service.listThreads;
      let calls = 0;
      service.listThreads = async () => { if (++calls === 1) return page([]); throw failure; };
      try {
        const result = await request(app).get('/api/agent/threads');
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
        expect(result.text).not.toContain('PRIVATE');
        expect(calls).toBe(2);
      } finally { service.listThreads = original; }
    });
  }

  test('DB error never becomes a successful empty list or a fallback scan', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    let calls = 0;
    service.listThreads = async () => { calls++; throw new Error('PRIVATE DB error'); };
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
      expect(result.text).not.toContain('PRIVATE');
      expect(calls).toBe(1);
    } finally { service.listThreads = original; }
  });

  test('a throwing native list is a typed 503, never a 200 empty list', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    service.listThreads = async () => { throw new Error('PRIVATE native failure'); };
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
      expect(result.body.data).toBeUndefined();
      expect(result.text).not.toContain('PRIVATE');
    } finally { service.listThreads = original; }
  });

  test('a genuine empty list stays 200 with an empty page', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    let calls = 0;
    service.listThreads = async () => { calls++; return { data: [], nextCursor: null }; };
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ data: [], nextCursor: null });
      expect(calls).toBe(2);
    } finally { service.listThreads = original; }
  });

  test('two-page cursor paging is unchanged', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const cursors: Array<string | null | undefined> = [];
    service.listThreads = async (params) => {
      cursors.push(params?.cursor);
      return params?.cursor === 'page-2' ? page(['thread-c']) : page(['thread-a', 'thread-b'], 'page-2');
    };
    try {
      const first = await request(app).get('/api/agent/threads');
      expect(first.status).toBe(200);
      expect(first.body).toEqual(page(['thread-a', 'thread-b'], 'page-2'));
      const second = await request(app).get(`/api/agent/threads?cursor=${first.body.nextCursor}`);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(page(['thread-c']));
      expect(cursors).toEqual([undefined, 'page-2']);
    } finally { service.listThreads = original; }
  });

  test('sub-agents of a parent still list as before', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    const parent = '0000000c-0000-4000-8000-000000000003';
    const calls: NativeThreadListParams[] = [];
    service.listThreads = async (params) => {
      calls.push(params!);
      return params?.parentThreadId === parent ? page(['0000000d-0000-4000-8000-000000000004']) : page([]);
    };
    try {
      const result = await request(app).get(`/api/agent/threads?sources=subagents&parent=${parent}`);
      expect(result.status).toBe(200);
      expect(result.body).toEqual(page(['0000000d-0000-4000-8000-000000000004']));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ parentThreadId: parent, useStateDbOnly: true });
    } finally { service.listThreads = original; }
  });

  const malformedPages: Array<[string, unknown]> = [
    ['no data array', { nextCursor: null }],
    ['a non-array data object', { data: {}, nextCursor: null }],
    ['a string data field', { data: 'PRIVATE', nextCursor: null }],
    ['a non-string cursor', { data: [], nextCursor: 7 }],
    ['null', null],
  ];
  for (const [label, malformed] of malformedPages) {
    test(`a malformed native page (${label}) is a typed 503`, async () => {
      const service = getCodexService();
      const original = service.listThreads;
      service.listThreads = async () => malformed as v2.ThreadListResponse;
      try {
        const result = await request(app).get('/api/agent/threads');
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
        expect(result.text).not.toContain('PRIVATE');
      } finally { service.listThreads = original; }
    });
  }

  // The native contract ends a list with an explicit `nextCursor: null`. A page
  // whose cursor key is omitted is not evidence the list ended.
  for (const [label, omitted] of [
    ['an empty page', { data: [] }],
    ['a nonempty page', { data: [{ id: 'thread-a' }] }],
    ['an explicit undefined cursor', { data: [], nextCursor: undefined }],
  ] as const) {
    test(`a native page with an omitted nextCursor (${label}) is a typed 503, never "no threads"`, async () => {
      const service = getCodexService();
      const original = service.listThreads;
      service.listThreads = async () => omitted as unknown as v2.ThreadListResponse;
      try {
        const result = await request(app).get('/api/agent/threads');
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
        expect(result.body.data).toBeUndefined();
      } finally { service.listThreads = original; }
    });
  }

  test('an omitted nextCursor on the fallback scan after an empty DB page is a typed 503', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    let calls = 0;
    service.listThreads = async () => (++calls === 1 ? page([]) : { data: [] } as unknown as v2.ThreadListResponse);
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
      expect(calls).toBe(2);
    } finally { service.listThreads = original; }
  });

  test('an explicit null nextCursor with empty data is a genuine empty 200', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    service.listThreads = async () => ({ data: [], nextCursor: null });
    try {
      const result = await request(app).get('/api/agent/threads?sources=subagents&parent=0000000e-0000-4000-8000-000000000005');
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ data: [], nextCursor: null });
    } finally { service.listThreads = original; }
  });

  test('a string nextCursor continues the list', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    service.listThreads = async () => page(['thread-a'], 'opaque-continue');
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(200);
      expect(result.body).toEqual(page(['thread-a'], 'opaque-continue'));
    } finally { service.listThreads = original; }
  });

  test('a malformed fallback scan after an empty DB page is a typed 503', async () => {
    const service = getCodexService();
    const original = service.listThreads;
    let calls = 0;
    service.listThreads = async () => (++calls === 1 ? page([]) : { data: {} } as unknown as v2.ThreadListResponse);
    try {
      const result = await request(app).get('/api/agent/threads');
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'native_thread_list_unavailable' });
      expect(calls).toBe(2);
    } finally { service.listThreads = original; }
  });
});
