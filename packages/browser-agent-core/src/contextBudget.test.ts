import { expect, test } from 'bun:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { createInitialSystemMessage } from '@earendil-works/pi-ai';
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

test('the Pi initial system message is not charged again after its prompt and tools', () => {
  const systemPrompt = 'P'.repeat(2235);
  const tools = Array.from({ length: 4 }, (_, index) => ({
    name: `tool_${index}`, description: 'D'.repeat(380), parameters: {
      type: 'object', properties: {},
    },
  }));
  const system = createInitialSystemMessage(systemPrompt, tools);
  expect(system).not.toBeNull();
  const messages = [system!, user('U'.repeat(250))];
  const bounded = boundBrowserModelContext(messages, {
    contextWindow: 8192, maxTokens: 384, systemPrompt, tools,
  });
  expect(bounded).toEqual(messages);
  expect(system?.toolsAdded).toHaveLength(4);
});

test('an unrelated system message still consumes its own capacity', () => {
  const systemPrompt = 'P'.repeat(2235);
  const tools = Array.from({ length: 4 }, (_, index) => ({
    name: `tool_${index}`, description: 'D'.repeat(380),
    parameters: { type: 'object', properties: {} },
  }));
  const configured = createInitialSystemMessage(systemPrompt, tools)!;
  const additional: AgentMessage = { role: 'system', content: 'Z'.repeat(3000), timestamp };
  expect(() => boundBrowserModelContext([configured, additional, user('U'.repeat(250))], {
    contextWindow: 8192, maxTokens: 384, systemPrompt, tools,
  })).toThrow(BrowserContextOverflowError);
});
