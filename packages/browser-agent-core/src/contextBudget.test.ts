import { expect, test } from 'bun:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { boundBrowserModelContext, BrowserContextOverflowError } from './contextBudget';

const timestamp = 1;
const user = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp });
const toolUse = (id: string): AgentMessage => ({ role: 'assistant', timestamp,
  api: 'browser-local', provider: 'browser', model: 'local', stopReason: 'toolUse',
  content: [{ type: 'toolCall', id, name: 'measure', arguments: { id } }],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
const result = (id: string): AgentMessage => ({ role: 'toolResult', toolCallId: id,
  toolName: 'measure', content: [{ type: 'text', text: id }], isError: false, timestamp });

test('bounded 8192-token input keeps complete recent user/tool dependency groups', () => {
  const old = [user('old'.repeat(1250)), toolUse('old'), result('old')];
  const recent = [user('recent'.repeat(620)), toolUse('recent'), result('recent')];
  const newest = [user('newest'), toolUse('newest'), result('newest')];
  const full = [...old, ...recent, ...newest];
  const kept = boundBrowserModelContext(full, { contextWindow: 8192, maxTokens: 384,
    systemPrompt: 'You are an assistant.', tools: [{ name: 'measure', parameters: {} }] });
  expect(kept).toEqual([...recent, ...newest]);
  expect(full).toEqual([...old, ...recent, ...newest]);
});

test('newest tool dependency group cannot be split to satisfy the context budget', () => {
  const newest = [user('run'), toolUse('required'), result('r'.repeat(7600))];
  expect(() => boundBrowserModelContext(newest, { contextWindow: 8192, maxTokens: 384,
    systemPrompt: 'Measure', tools: [{ name: 'measure', parameters: {} }] }))
    .toThrow(BrowserContextOverflowError);
});

test('system and tool declarations consume the budget and are never dropped', () => {
  expect(() => boundBrowserModelContext([user('run')], { contextWindow: 8192, maxTokens: 384,
    systemPrompt: 's'.repeat(7900), tools: [{ name: 'measure', parameters: {} }] }))
    .toThrow(BrowserContextOverflowError);
});
