import { marked } from 'marked';

/**
 * Check whether the end of `text` sits inside an unclosed fenced code block
 * (``` or ~~~). Incremental block caching only freezes boundaries outside open fences.
 */
function endsWithOpenFence(text: string): boolean {
  let openFenceChar: string | null = null;
  let openFenceLen = 0;

  for (const line of text.split('\n')) {
    const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const marker = match[1];
    const markerChar = marker[0];
    const trailing = match[2];

    if (openFenceChar === null) {
      // Backtick info strings cannot contain backticks per CommonMark
      if (markerChar === '`' && trailing.includes('`')) continue;
      openFenceChar = markerChar;
      openFenceLen = marker.length;
    } else if (markerChar === openFenceChar && marker.length >= openFenceLen && trailing.trim() === '') {
      openFenceChar = null;
      openFenceLen = 0;
    }
  }

  return openFenceChar !== null;
}

export function parseMarkdownIntoBlocks(markdown: string): string[] {
  if (!markdown) return [];
  try {
    const tokens = marked.lexer(markdown);
    return tokens.map((token) => token.raw);
  } catch {
    return [markdown];
  }
}

/**
 * Incrementally split streaming markdown into top-level blocks.
 * When new tokens append to `prevMarkdown`, closed prefix blocks outside open code
 * fences keep their exact slices and `marked.lexer` runs only on the trailing tail.
 */
export function splitMarkdownBlocksIncremental(
  markdown: string,
  prevMarkdown: string,
  prevBlocks: readonly string[],
): string[] {
  if (!markdown) return [];
  if (markdown === prevMarkdown && prevBlocks.length > 0) {
    return prevBlocks as string[];
  }

  if (prevMarkdown && prevBlocks.length > 1 && markdown.startsWith(prevMarkdown)) {
    const frozenBlocks = prevBlocks.slice(0, -1);
    let frozenLength = 0;
    for (const block of frozenBlocks) {
      frozenLength += block.length;
    }
    const frozenPrefix = markdown.slice(0, frozenLength);
    if (frozenLength > 0 && frozenLength <= prevMarkdown.length && !endsWithOpenFence(frozenPrefix)) {
      const trailingSource = markdown.slice(frozenLength);
      const trailingBlocks = parseMarkdownIntoBlocks(trailingSource);
      if (trailingBlocks.length > 0) {
        return [...frozenBlocks, ...trailingBlocks];
      }
    }
  }

  return parseMarkdownIntoBlocks(markdown);
}
