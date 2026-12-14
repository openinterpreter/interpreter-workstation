// node --import tsx --test scripts/fixtures/primarySend.browser.ts
// Disposable Chrome context. All routes, speech, and stream data are synthetic;
// Return, focused button activation and touch use the browser's default actions.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { phonePage, phoneScript } from '../../server/deviceConnections/primaryPage';

test('Primary composer Return never sends; explicit Send posts once', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const finish of ['final', 'edit', 'composition']) {
      for (const activation of ['focused Enter', 'tap']) {
        await t.test(finish + ' → ' + activation, async () => {
          const context = await browser.newContext({ hasTouch: true, serviceWorkers: 'block' });
          try {
            const page = await context.newPage();
            const origin = 'https://primary.invalid';
            await context.route('**/*', route => {
              const url = route.request().url();
              if (url === origin + '/primary/') return route.fulfill({ contentType: 'text/html', body: phonePage });
              if (url === origin + '/primary/app.js') return route.fulfill({ contentType: 'text/javascript', body: phoneScript });
              return route.abort();
            });
            page.setDefaultTimeout(4000);
            await page.addInitScript(`(() => {
              // Count synchronously, including any implicit trusted click before submit.
              const requests = [];
              Object.assign(window, {
                requests,
                fetch: async (url, init) => {
                  requests.push([url, init.method, init.body]);
                  return new Response(null, { status: 202 });
                },
                EventSource: function () {
                  queueMicrotask(() => this.onmessage?.(new MessageEvent('message', {
                    data: JSON.stringify({ running: true, messages: [] }),
                  })));
                },
              });
            })()`);
            await page.goto(origin + '/primary/');
            const input = page.getByRole('textbox');
            const send = page.getByRole('button', { name: 'Send', exact: true });
            const requests = () => page.evaluate(() => Reflect.get(window, 'requests'));
            await page.evaluate(() => document.dispatchEvent(new CustomEvent('primary-dictation', {
              detail: JSON.stringify({ type: 'available', id: '' }),
            })));
            await page.locator('#dictate').tap();
            await page.evaluate(final => {
              const id = document.querySelector<HTMLButtonElement>('#dictate')!.dataset.session;
              if (!id) throw Error('Missing dictation session');
              for (const result of [{ type: 'started', id }, { type: final ? 'final' : 'partial', id, text: 'Draft' }]) {
                document.dispatchEvent(new CustomEvent('primary-dictation', { detail: JSON.stringify(result) }));
              }
            }, finish === 'final');
            await input.focus();
            if (finish === 'edit') await page.keyboard.type('!');
            if (finish === 'composition') {
              const cdp = await context.newCDPSession(page);
              await cdp.send('Input.imeSetComposition', { text: 'あ', selectionStart: 1, selectionEnd: 1 });
              assert.equal(await page.locator('#dictate').getAttribute('data-session'), null);
              await cdp.send('Input.insertText', { text: 'あ' });
            }
            const draft = finish === 'final' ? 'Draft' : finish === 'edit' ? 'Draft!' : 'Draftあ';
            assert.equal(await input.inputValue(), draft);
            assert.ok(await send.isEnabled());
            await input.press('Enter');
            assert.deepEqual(await requests(), [], 'Composer Return must not POST');
            assert.equal(await input.inputValue(), draft);
            if (activation === 'tap') await send.tap();
            else await send.press('Enter');
            assert.deepEqual(await requests(), [['/primary/message', 'POST', JSON.stringify({ text: draft })]]);
            assert.equal(await input.inputValue(), '');
          } finally {
            await context.close();
          }
        });
      }
    }
  } finally {
    await browser.close();
  }
});
