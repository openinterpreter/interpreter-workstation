import { describe, expect, test } from 'bun:test';
import { parseMarkdownIntoBlocks, splitMarkdownBlocksIncremental } from './markdownBlocks';

describe('markdownBlocks incremental caching', () => {
  test('reuses frozen prefix block identities when streaming tokens append', () => {
    const step1 = '# Title\n\nFirst paragraph.';
    const blocks1 = splitMarkdownBlocksIncremental(step1, '', []);
    expect(blocks1.length).toBeGreaterThanOrEqual(2);

    const step2 = `${step1}\n\nSecond paragraph`;
    const blocks2 = splitMarkdownBlocksIncremental(step2, step1, blocks1);
    expect(blocks2[0]).toBe(blocks1[0]);
    expect(blocks2.join('')).toBe(step2);

    const step3 = `${step2} continues here.`;
    const blocks3 = splitMarkdownBlocksIncremental(step3, step2, blocks2);
    expect(blocks3[0]).toBe(blocks2[0]);
    expect(blocks3[1]).toBe(blocks2[1]);
    expect(blocks3.join('')).toBe(step3);
  });

  test('falls back cleanly when markdown does not append monotonically', () => {
    const step1 = '# Title\n\nOld text';
    const blocks1 = parseMarkdownIntoBlocks(step1);
    const replaced = '# Replaced\n\nNew body';
    const blocks2 = splitMarkdownBlocksIncremental(replaced, step1, blocks1);
    expect(blocks2).toEqual(parseMarkdownIntoBlocks(replaced));
  });

  test('does not freeze prefix ending mid-fence', () => {
    const open = '```ts\nconst a = 1;\n\nconst b = 2;';
    const blocks1 = parseMarkdownIntoBlocks(open);
    const closed = `${open}\n\`\`\`\n\nAfter code`;
    const blocks2 = splitMarkdownBlocksIncremental(closed, open, blocks1);
    expect(blocks2).toEqual(parseMarkdownIntoBlocks(closed));
  });
});
