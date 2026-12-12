#!/usr/bin/env node
// A minimal stdio MCP server for the runtime contract test. It speaks
// newline-delimited JSON-RPC, needs no network, and offers just enough to
// drive the runtime's MCP surface: a plain tool, a tool that reports progress,
// a tool that asks the client for input (elicitation), and one resource.
import { createInterface } from 'node:readline';

const pending = new Map();
let nextId = 1;

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function requestClient(method, params) {
  const id = `stub-${nextId++}`;
  send({ id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Returns its text argument.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'progress',
    description: 'Reports progress once, then returns.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'elicit',
    description: 'Asks the client a question, then returns the answer.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(params) {
  const args = params?.arguments ?? {};
  if (params?.name === 'echo') {
    return { content: [{ type: 'text', text: `echo:${args.text ?? ''}` }] };
  }
  if (params?.name === 'progress') {
    const progressToken = params?._meta?.progressToken;
    if (progressToken !== undefined) {
      send({
        method: 'notifications/progress',
        params: { progressToken, progress: 1, total: 2, message: 'contract progress' },
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return { content: [{ type: 'text', text: `progress done token=${progressToken === undefined ? 'none' : 'sent'}` }] };
  }
  if (params?.name === 'elicit') {
    const answer = await requestClient('elicitation/create', {
      message: 'Contract elicitation question',
      requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    return { content: [{ type: 'text', text: `elicited:${JSON.stringify(answer ?? null)}` }] };
  }
  throw Object.assign(new Error(`unknown tool ${params?.name}`), { code: -32602 });
}

async function handle(message) {
  if (message.id !== undefined && !message.method) {
    const resolve = pending.get(message.id);
    pending.delete(message.id);
    resolve?.(message.result ?? message.error ?? null);
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return; // notifications from the client
  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'contract-stub', version: '1.0.0' },
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: TOOLS };
        break;
      case 'tools/call':
        result = await callTool(params);
        break;
      case 'resources/list':
        result = { resources: [{ uri: 'contract://note', name: 'note', mimeType: 'text/plain' }] };
        break;
      case 'resources/templates/list':
        result = { resourceTemplates: [] };
        break;
      case 'resources/read':
        result = { contents: [{ uri: params?.uri ?? 'contract://note', mimeType: 'text/plain', text: 'contract resource' }] };
        break;
      case 'prompts/list':
        result = { prompts: [] };
        break;
      default:
        send({ id, error: { code: -32601, message: `method not found: ${method}` } });
        return;
    }
    send({ id, result });
  } catch (error) {
    send({ id, error: { code: error.code ?? -32603, message: String(error.message ?? error) } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  void handle(message);
});
