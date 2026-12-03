/// <reference path="../packages/browser-agent-core/src/wasm-url.d.ts" />
/** Test-only browser entry: exercise the real Simple/AgentThread/composer/messages stack without a model download. */
import { createRoot } from 'react-dom/client';
// These Pi dependencies belong to the nested browser-core workspace package.
import { createAssistantMessageEventStream, type Model } from '../packages/browser-agent-core/node_modules/@earendil-works/pi-ai';
import type { StreamFn } from '../packages/browser-agent-core/node_modules/@earendil-works/pi-agent-core';
import { BrowserPiAppServerSession, IndexedDbPiTranscriptStore } from '../packages/browser-agent-core/src/index';
import { SimpleBrowserProject } from '../src/browser-project/SimpleBrowserProject';
import { LowerLeftNoticeProvider } from '../src/contexts/LowerLeftNoticesContext';
import { ToastProvider } from '../src/contexts/ToastContext';
import { MemoryProjectFiles } from '../src/browser-project/project';
import { projectFilesWorkspaceCapability } from '../src/browser-project/workspace';
import { profiles } from '../src/ipc';
import type { BrowserProjectBackend } from '../src/browser-project/host';

const threadId = 'composition_thread';
const model = { id: 'fixture_model', name: 'Synthetic local fixture', api: 'browser-local',
  provider: 'browser-fixture', baseUrl: '', input: ['text'], reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192, maxTokens: 256 } as Model<any>;
let toolCalls = 0;
let modelCalls = 0;
const streamFn: StreamFn = (_model, context) => {
  modelCalls++;
  const afterTool = context.messages[context.messages.length - 1]?.role === 'toolResult';
  const content = afterTool
    ? [{ type: 'text' as const, text: `Synthetic result verified after ${toolCalls} tool calls` }]
    : [{ type: 'toolCall' as const, id: `fixture_${modelCalls}`,
      name: 'measure_fixture', arguments: {} }];
  const message = { role: 'assistant' as const, content, api: model.api,
    provider: model.provider, model: model.id, timestamp: Date.now(),
    stopReason: afterTool ? 'stop' as const : 'toolUse' as const,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => { stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason, message }); });
  return stream;
};

declare global {
  interface Window { __browserCompositionFixture?: {
    projectId: string; threadId: string; modelCalls: () => number; toolCalls: () => number;
    history: () => unknown; nativeRequests: () => number;
  }; }
}

export async function mountBrowserProjectComposition(projectId: string,
  nativeRequests: () => number) {
  const root = document.getElementById('root');
  if (!root) throw new Error('Fixture root unavailable');
  const storage = new IndexedDbPiTranscriptStore('browser-project-composition-fixture');
  const session = await BrowserPiAppServerSession.open({ projectId, threadId, model,
    streamFn, systemPrompt: 'Use the registered measurement tool once per user turn.',
    tools: [{ name: 'measure_fixture', label: 'Measure fixture',
      description: 'Deterministic test-only measurement',
      parameters: { type: 'object', properties: {} },
      execute: async () => { toolCalls++; return { content: [{ type: 'text' as const,
        text: `Measurement ${toolCalls}` }], details: null }; } }],
    presentationValidator: candidate => candidate.tools.length === 1 &&
      candidate.tools[0]?.success && candidate.answer.includes('Synthetic result verified')
      ? { accept: true } : { accept: false, reason: 'Fixture result not verified' },
  }, storage);
  if (!(await profiles.list()).profiles.some((profile: { modelId: string }) =>
    profile.modelId === model.id)) {
    const profile = { id: 'composition_fixture_profile', name: model.name, provider: 'local' as const,
      modelId: model.id, isBuiltin: false };
    await profiles.create(profile);
    await profiles.setDefault(profile.id);
  }
  const backend: BrowserProjectBackend = { projectId,
    request: session.appServer.request.bind(session.appServer),
    downloadModel: async () => { throw new Error('No model download in synthetic fixture'); },
    openSession: async selected => {
      if (selected !== model.id) throw new Error('Fixture model mismatch');
      return { projectId, threadId, model: { id: model.id, name: model.name },
        appServer: session.appServer, stream: session.stream.bind(session),
        dispose: () => session.dispose() };
    },
  };
  window.__browserCompositionFixture = { projectId, threadId,
    modelCalls: () => modelCalls, toolCalls: () => toolCalls,
    history: () => session.historyThread(), nativeRequests };
  createRoot(root).render(<LowerLeftNoticeProvider><ToastProvider>
    <SimpleBrowserProject backend={backend}
      projectFiles={projectFilesWorkspaceCapability(projectId, new MemoryProjectFiles())}
      canvas={<div>Fixture canvas</div>} onOpenSettings={() => {}}
      onCloseSettings={() => {}} onLeaveFeedback={() => {}} />
  </ToastProvider></LowerLeftNoticeProvider>);
}
