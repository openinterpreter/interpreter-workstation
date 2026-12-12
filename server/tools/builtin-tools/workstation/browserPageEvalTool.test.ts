import { afterEach, describe, expect, test } from 'bun:test';
import {
  browserPageEvalTool,
  setBrowserPageEvalProviderForTest,
  setBrowserPageEvalRelayEnsureProviderForTest,
} from './browserPageEvalTool';

afterEach(() => {
  setBrowserPageEvalProviderForTest(null);
  setBrowserPageEvalRelayEnsureProviderForTest(null);
});

describe('browserPageEvalTool', () => {
  test('validates required inputs and forwards script evaluation to relay provider', async () => {
    let ensured = false;
    let received: unknown = null;
    setBrowserPageEvalRelayEnsureProviderForTest(async () => {
      ensured = true;
    });
    setBrowserPageEvalProviderForTest(async (input) => {
      received = input;
      return {
        tabRef: input.tabRef,
        chromeTabId: 42,
        type: 'object',
        value: { title: 'Expense Form', fields: 4 },
      };
    });

    const missingTab = await browserPageEvalTool.handler({ tab_ref: '   ', expression: '1+1' });
    expect(missingTab.isError).toBe(true);

    const missingExpr = await browserPageEvalTool.handler({ tab_ref: 'ext:chrome-tab:42', expression: ' ' });
    expect(missingExpr.isError).toBe(true);

    const ok = await browserPageEvalTool.handler({
      tab_ref: 'ext:chrome-tab:42',
      expression: '({ title: document.title, fields: document.forms.length })',
    });
    expect(ensured).toBe(true);
    expect(received).toEqual({
      tabRef: 'ext:chrome-tab:42',
      expression: '({ title: document.title, fields: document.forms.length })',
      returnByValue: true,
      awaitPromise: true,
    });
    expect(ok.isError).toBe(false);
    expect(ok.content[0]?.text).toContain('Evaluated in ext:chrome-tab:42 (chromeTabId=42)');
    expect(ok.content[0]?.text).toContain('"fields": 4');
  });
});
