import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';

import { test, expect, withSetupPhase } from './fixtures';
import {
  apiCall,
  setWorkspace,
  setupPageLogging,
  waitForAppReady,
  waitForFileTreeLoaded,
  waitForResponseWithErrorCheck,
} from './helpers';
import { sel } from './selectors';
import { buildSse } from './voice-test-utils';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIKI_FIXTURE_DIR = path.join(__dirname, 'fixtures', 'wiki-workspace-template');
const LLM_WIKI_DOC_PATH = path.join(__dirname, '..', 'docs', 'llm-wiki.md');

function formatDate(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addDays(date: Date, deltaDays: number): Date {
  const nextDate = new Date(date);
  nextDate.setDate(nextDate.getDate() + deltaDays);
  return nextDate;
}

function createFreshWikiWorkspace(): {
  workspacePath: string;
  todayLabel: string;
  yesterdayLabel: string;
  indexPath: string;
  persistentWikiPath: string;
  rawSourcePath: string;
} {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'interpreter-wiki-e2e-'));
  fs.cpSync(WIKI_FIXTURE_DIR, workspacePath, { recursive: true });

  const rawSourcePath = path.join(workspacePath, 'raw', 'llm-wiki.md');
  fs.copyFileSync(LLM_WIKI_DOC_PATH, rawSourcePath);

  const today = new Date();
  const yesterday = addDays(today, -1);
  const todayLabel = formatDate(today);
  const yesterdayLabel = formatDate(yesterday);
  const yesterdayPath = path.join(workspacePath, 'daily', `${yesterdayLabel}.md`);
  fs.writeFileSync(
    yesterdayPath,
    `# ${yesterdayLabel}

## Tasks

- [x] Seed the wiki fixture

## Notes

## Journal
`,
    'utf-8',
  );

  return {
    workspacePath,
    todayLabel,
    yesterdayLabel,
    indexPath: path.join(workspacePath, 'index.md'),
    persistentWikiPath: path.join(workspacePath, 'wiki', 'concepts', 'persistent-wiki.md'),
    rawSourcePath,
  };
}

test.describe('Wiki workflows', () => {
  let wikiWorkspace: ReturnType<typeof createFreshWikiWorkspace>;
  const workspacesToCleanup: string[] = [];

  test.beforeEach(async ({ page }) => {
    setupPageLogging(page, 'WikiWorkflows');
    wikiWorkspace = createFreshWikiWorkspace();
    workspacesToCleanup.push(wikiWorkspace.workspacePath);
    await withSetupPhase(page, async () => {
      await waitForAppReady(page);
      await setWorkspace(page, wikiWorkspace.workspacePath);
      await page.waitForTimeout(800);
      await waitForFileTreeLoaded(page);
    }, 1000);
  });

  test.afterAll(async () => {
    for (const workspacePath of workspacesToCleanup.splice(0)) {
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  test('classifies wiki workspaces and sends the seeded Ask my wiki prompt through chat', async ({ page }) => {
    test.setTimeout(90000);

    const workspaceType = await apiCall(page, 'GET', '/api/workspace/type');
    expect(workspaceType.ok).toBe(true);
    expect(workspaceType.data).toMatchObject({
      kind: 'wiki',
      hasWikiStructure: true,
      hasIndexMd: true,
      hasLogMd: true,
    });

    const threadId = randomUUID();
    const streamRequests: string[] = [];
    await page.route('**/api/agent/chat/stream**', async (route) => {
      const request = route.request().postDataJSON() as { message?: string } | undefined;
      streamRequests.push(typeof request?.message === 'string' ? request.message : '');
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: buildSse([
          { event: 'thread', payload: { threadId } },
          { event: 'delta', payload: { text: 'Stubbed wiki answer.' } },
        ]),
      });
    });
    await page.route(`**/api/agent/threads/${threadId}**`, async (route) => {
      const latestPrompt = streamRequests.length > 0 ? streamRequests[streamRequests.length - 1]! : '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          thread: {
            id: threadId,
            preview: 'Stubbed wiki answer.',
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            turns: [
              {
                id: `turn-${threadId}-1`,
                status: 'completed',
                items: [
                  {
                    type: 'userMessage',
                    id: `user-${threadId}-1`,
                    content: [{ type: 'text', text: latestPrompt, text_elements: [] }],
                  },
                  {
                    type: 'agentMessage',
                    id: `assistant-${threadId}-1`,
                    text: 'Stubbed wiki answer.',
                    phase: 'final_answer',
                  },
                ],
              },
            ],
          },
        }),
      });
    });

    await page.locator(sel.suggestionPill('cat:analyze')).click();
    await expect(page.locator(sel.suggestionPill('analyze:ask-wiki'))).toBeVisible({ timeout: 10000 });
    await expect(page.locator(sel.suggestionPill('analyze:check-contradictions'))).toBeVisible({ timeout: 10000 });

    await page.locator(sel.suggestionPill('analyze:ask-wiki')).click();

    const composer = page.locator(sel('mainComposerInput'));
    await expect(composer).toContainText('Read $wiki-maintainer. Read index.md first', { timeout: 10000 });
    await expect(composer).toContainText('([[Page Name]]) citations.', { timeout: 10000 });
    await composer.click();
    await page.keyboard.type('How is this different from RAG?', { delay: 5 });
    await page.keyboard.press('Enter');

    const thread = page.locator(sel.activeAgentThread());
    const typingIndicator = page.locator(sel('typingIndicator'));
    await waitForResponseWithErrorCheck(page, typingIndicator, thread, 15000);

    await expect(thread.getByText('Stubbed wiki answer.')).toBeVisible({ timeout: 15000 });
    expect(streamRequests).toHaveLength(1);
    expect(streamRequests[0]).toContain('Read $wiki-maintainer. Read index.md first');
    expect(streamRequests[0]).toContain('How is this different from RAG?');
  });
});
