import { describe, test, expect } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { fetchMediaAiJson, runMediaAiProxyStream, uploadLocalFileToHostedMedia } from './proxy';
const {
  buildValidationFailureMessage,
  normalizeLocalPathInput,
  parseRunMediaModelInputArg,
  runMediaModelTool,
  shouldUploadParam,
} = await import('./runModelTool');

function getExampleLocalPath(): string {
  return process.platform === 'win32'
    ? 'C:\\Users\\example\\image.png'
    : '/Users/example/image.png';
}

describe('parseRunMediaModelInputArg', () => {
  test('parses valid JSON object string', () => {
    const parsed = parseRunMediaModelInputArg('{"prompt":"bike gear","num_images":1}');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toEqual({ prompt: 'bike gear', num_images: 1 });
    }
  });

  test('rejects non-string input', () => {
    const parsed = parseRunMediaModelInputArg({ prompt: 'bike gear' });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('input must be a JSON string');
    }
  });

  test('rejects invalid JSON input string', () => {
    const parsed = parseRunMediaModelInputArg('{"prompt":"bike gear"');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('input must be valid JSON');
    }
  });

  test('rejects JSON that does not decode to object', () => {
    const parsed = parseRunMediaModelInputArg('"just a string"');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('must decode to an object');
    }
  });
});

describe('buildValidationFailureMessage', () => {
  test('returns fallback guidance when schema is unavailable', () => {
    const message = buildValidationFailureMessage({
      endpointId: 'fal-ai/flux-2',
      falErrorMessage: 'fal request failed (GET ...): 422 Unprocessable Entity',
      providedInput: {},
      inputParameters: null,
    });

    expect(message).toContain('Failed to run media model for "fal-ai/flux-2"');
    expect(message).toContain('provided_input_keys: (none)');
    expect(message).toContain('expected_input_parameters: unavailable for this endpoint');
  });

  test('highlights missing required fields and shows example', () => {
    const message = buildValidationFailureMessage({
      endpointId: 'fal-ai/flux-2',
      falErrorMessage: 'fal request failed (GET ...): input.prompt: Field required',
      providedInput: {},
      inputParameters: {
        prompt: {
          type: 'string',
          required: true,
          description: 'The prompt to generate an image from.',
        },
        num_images: {
          type: 'integer',
          required: false,
          default: 1,
        },
      },
    });

    expect(message).toContain('missing_required_input_keys: prompt');
    expect(message).toContain('- prompt (required, string');
    expect(message).toContain('minimal_valid_tool_call:');
    expect(message).toContain('\\"prompt\\"');
  });

  test('does not report missing required fields when provided', () => {
    const message = buildValidationFailureMessage({
      endpointId: 'fal-ai/flux-2',
      falErrorMessage: 'fal request failed (GET ...): input.num_images: should be >= 1',
      providedInput: { prompt: 'gear photo' },
      inputParameters: {
        prompt: {
          type: 'string',
          required: true,
          description: 'The prompt to generate an image from.',
        },
      },
    });

    expect(message).toContain('provided_input_keys: prompt');
    expect(message).toContain('missing_required_input_keys: (none)');
  });
});

describe('shouldUploadParam', () => {
  test('accepts singular _url key with local file path', () => {
    expect(shouldUploadParam('image_url', '/Users/example/image.png')).toBe(true);
  });

  test('accepts plural _urls key with indexed local file path', () => {
    expect(shouldUploadParam('image_urls[0]', '/Users/example/image.png')).toBe(true);
  });

  test('accepts nested plural _urls key with indexed local file path', () => {
    expect(shouldUploadParam('input.image_urls[1]', '/Users/example/image.png')).toBe(true);
  });

  test('rejects URL values (already remote)', () => {
    expect(shouldUploadParam('image_urls[0]', 'https://example.com/image.png')).toBe(false);
  });

  test('rejects non-url parameter names', () => {
    expect(shouldUploadParam('prompt', '/Users/example/image.png')).toBe(false);
  });
});

describe('normalizeLocalPathInput', () => {
  test('passes through normal file path', () => {
    const localPath = getExampleLocalPath();
    expect(normalizeLocalPathInput(localPath)).toBe(localPath);
  });

  test('converts file URL to local path', () => {
    const localPath = getExampleLocalPath();
    const fileUrl = pathToFileURL(localPath).href;
    expect(normalizeLocalPathInput(fileUrl)).toBe(localPath);
  });
});

describe('runMediaModelTool progress reporting', () => {
  test('requires output_dir when saving outputs to workspace', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;

    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called when output_dir is missing');
    }) as typeof fetch;

    try {
      const result = await runMediaModelTool.handler({
        endpoint_id: 'fal-ai/ben/v2/video',
        input: '{"video_url":"https://example.com/input.mp4","output_format":"webm"}',
      }, {
        workspace: '/tmp/workspace',
      });

      expect(result.isError).toBeTrue();
      expect(result.content[0]?.type).toBe('text');
      expect((result.content[0] as { text?: string }).text)
        .toContain('output_dir is required when save_to_workspace is true');
      expect(fetchCalled).toBeFalse();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('retired hosted tools cannot upload, enqueue or fetch', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error('Unexpected network request');
    }) as typeof fetch;
    try {
      await expect(uploadLocalFileToHostedMedia('missing-file')).rejects.toThrow('unavailable');
      await expect(fetchMediaAiJson('/models')).rejects.toThrow('unavailable');
      await expect(runMediaAiProxyStream({
        endpointId: 'example', input: {}, timeoutSeconds: 1,
      })).rejects.toThrow('unavailable');
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
