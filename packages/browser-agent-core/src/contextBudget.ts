import type { AgentMessage } from '@earendil-works/pi-agent-core';

/** The browser's context limit is a model-input limit, never a transcript-retention limit. */
export class BrowserContextOverflowError extends Error {
  readonly code = 'browserContextOverflow';
  constructor() { super('Browser model context capacity exceeded'); }
}

type Budget = Readonly<{ contextWindow: number; maxTokens: number; systemPrompt: string;
  tools: readonly { name: string; parameters: unknown; description?: string; label?: string }[] }>;
const encoder = new TextEncoder();
// The UTF-8 bytes of serialized contents conservatively bound ordinary BPE
// content tokens. Reserve additional room for template wrappers, tool syntax,
// role delimiters and the model's requested output; never silently trim a pair.
const TEMPLATE_RESERVE = 1024;
const PER_MESSAGE_RESERVE = 64;
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
const modelContent = (message: AgentMessage): unknown => {
  if (message.role === 'assistant') return { role: message.role,
    content: message.content.filter(part => part.type === 'text').map(part => part.type === 'text' && part.text),
    calls: message.content.filter(part => part.type === 'toolCall').map(part => part.type === 'toolCall' &&
      ({ id: part.id, name: part.name, arguments: part.arguments })) };
  if (message.role === 'toolResult') return { role: message.role, id: message.toolCallId,
    content: message.content.filter(part => part.type === 'text').map(part => part.type === 'text' && part.text) };
  return { role: message.role, content: message.content };
};

export function boundBrowserModelContext(messages: AgentMessage[], budget: Budget): AgentMessage[] {
  if (!Number.isSafeInteger(budget.contextWindow) || !Number.isSafeInteger(budget.maxTokens) ||
      budget.maxTokens < 1 || budget.contextWindow <= budget.maxTokens + TEMPLATE_RESERVE)
    throw new BrowserContextOverflowError();
  const toolDefinitions = budget.tools.map(({ name, description, label, parameters }) =>
    ({ name, description, label, parameters }));
  const fixedCost = bytes({ systemPrompt: budget.systemPrompt, tools: toolDefinitions });
  const available = budget.contextWindow - budget.maxTokens - TEMPLATE_RESERVE - fixedCost;
  if (available <= 0) throw new BrowserContextOverflowError();
  const prefix: AgentMessage[] = [];
  const groups: AgentMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'user') groups.push([message]);
    else if (!groups.length) prefix.push(message);
    else groups[groups.length - 1].push(message);
  }
  const cost = (group: AgentMessage[]) => bytes(group.map(modelContent)) + PER_MESSAGE_RESERVE * group.length;
  // Pi inserts the configured prompt as the first system message before this
  // transform runs. The fixed declaration charge already includes that prompt
  // and its tools; account for whichever representation is larger, not both.
  // A different system message (or any additional prefix) remains a separate
  // cost so unexpected context is never silently discounted.
  const initialSystem = prefix[0];
  const overlapsDeclarations = initialSystem?.role === 'system' &&
    initialSystem.content === budget.systemPrompt;
  const prefixCost = overlapsDeclarations
    ? Math.max(fixedCost, cost([initialSystem!])) + cost(prefix.slice(1))
    : fixedCost + cost(prefix);
  let remaining = available - (prefixCost - fixedCost);
  if (remaining <= 0) throw new BrowserContextOverflowError();
  // A model turn may depend on the current user's entire chain of tool calls.
  // Keep it whole; then include only the newest contiguous prior groups.
  const kept: AgentMessage[][] = [];
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index];
    const size = cost(group);
    if (size > remaining) {
      if (!kept.length) throw new BrowserContextOverflowError();
      break;
    }
    kept.unshift(group);
    remaining -= size;
  }
  return [...prefix, ...kept.flat()];
}
