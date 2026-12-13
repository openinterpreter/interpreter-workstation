import type { BuiltinToolContext, BuiltinToolDefinition } from '../../builtinTools';
import {
  ensureBrowserExtensionRelayRunning,
  evaluateBrowserControlPageScript,
} from '../../../utils/browserExtensionRelay';
import { retryBrowserPageToolAfterPermissionApproval } from './browserPermissionReviewPrompt';

type BrowserPageEvalInput = {
  tabRef: string;
  expression: string;
  returnByValue?: boolean;
  awaitPromise?: boolean;
};

type BrowserPageEvalResult = Awaited<ReturnType<typeof evaluateBrowserControlPageScript>>;

let browserPageEvalProvider: (input: BrowserPageEvalInput) => Promise<BrowserPageEvalResult> = evaluateBrowserControlPageScript;
let browserRelayEnsureProvider: () => Promise<void> = ensureBrowserExtensionRelayRunning;

export function setBrowserPageEvalProviderForTest(
  provider: ((input: BrowserPageEvalInput) => Promise<BrowserPageEvalResult>) | null,
): void {
  browserPageEvalProvider = provider ?? evaluateBrowserControlPageScript;
}

export function setBrowserPageEvalRelayEnsureProviderForTest(
  provider: (() => Promise<void>) | null,
): void {
  browserRelayEnsureProvider = provider ?? ensureBrowserExtensionRelayRunning;
}

export const browserPageEvalTool: BuiltinToolDefinition = {
  name: 'interpreter_browser_page_eval',
  description:
    'Evaluate JavaScript directly inside any observed Chrome tab (foreground or background) identified by `tab_ref` (e.g. `<profile-key>:chrome-tab:<chrome-tab-id>` from overlay context or `interpreter_whole_computer_state_get`) without switching tabs. Automatically claims the tab via CDP if needed so you can inspect DOM nodes, extract content/selectors, or manipulate elements directly without blind clicks.',
  inputSchema: {
    type: 'object',
    properties: {
      tab_ref: {
        type: 'string',
        description: 'Chrome tab ref (`<profile-key>:chrome-tab:<chrome-tab-id>`).',
      },
      expression: {
        type: 'string',
        description: 'JavaScript expression or IIFE to evaluate in the Chrome tab page context (supports top-level Promise return values).',
      },
    },
    required: ['tab_ref', 'expression'],
  },
  annotations: {
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
  },
  handler: async (args, context?: BuiltinToolContext) => {
    const tabRef = typeof args.tab_ref === 'string' ? args.tab_ref.trim() : '';
    const expression = typeof args.expression === 'string' ? args.expression : '';
    if (!tabRef) {
      return { content: [{ type: 'text', text: 'tab_ref must be a non-empty string.' }], isError: true };
    }
    if (!expression.trim()) {
      return { content: [{ type: 'text', text: 'expression must be a non-empty string.' }], isError: true };
    }

    const executeEval = async () => {
      await browserRelayEnsureProvider();
      return await browserPageEvalProvider({
        tabRef,
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
    };

    try {
      const res = await executeEval();
      const serialized = res.value !== undefined
        ? JSON.stringify(res.value, null, 2)
        : res.description ?? '(undefined)';
      return {
        content: [{
          type: 'text',
          text: `Evaluated in ${res.tabRef} (chromeTabId=${res.chromeTabId}):\n${serialized}`,
        }],
        isError: false,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const retryResult = await retryBrowserPageToolAfterPermissionApproval({
        toolName: 'interpreter_browser_page_eval',
        tabRef,
        message,
        attemptedAction: `Evaluate JavaScript in Chrome tab ${tabRef}.`,
        permissionKind: 'action',
        context,
      }, executeEval);
      if (retryResult) {
        const serialized = retryResult.value !== undefined
          ? JSON.stringify(retryResult.value, null, 2)
          : retryResult.description ?? '(undefined)';
        return {
          content: [{
            type: 'text',
            text: `Evaluated in ${retryResult.tabRef} (chromeTabId=${retryResult.chromeTabId}):\n${serialized}`,
          }],
          isError: false,
        };
      }
      return {
        content: [{ type: 'text', text: message }],
        isError: true,
      };
    }
  },
};
