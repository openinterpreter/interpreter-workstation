import type { Profile } from './profile';
import { getApiPresetBaseURL } from './provider';

export type SetupConnection = Pick<Profile, 'modelId' | 'baseURL' | 'apiFormat' | 'apiKey' | 'environmentKey'> & {
  runtime?: 'ollama' | 'lmstudio';
};

export const SETUP_LOOPBACK = {
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
};

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

// Never use a renderer-supplied variable name to read arbitrary host secrets.
export const SETUP_KEY_ENDPOINTS = new Map([
  ['OPENAI_API_KEY', getApiPresetBaseURL('openai')],
  ['ANTHROPIC_API_KEY', getApiPresetBaseURL('anthropic')],
  ['OPENROUTER_API_KEY', getApiPresetBaseURL('openrouter')],
  ['GROQ_API_KEY', getApiPresetBaseURL('groq')],
  ['DEEPSEEK_API_KEY', getApiPresetBaseURL('deepseek')],
  ['GEMINI_API_KEY', GEMINI_BASE_URL],
  ['GOOGLE_API_KEY', GEMINI_BASE_URL],
]);

export function setupEndpoint(value?: string): URL | null {
  try {
    const url = new URL(value || '');
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export const setupErrors = {
  endpoint: 'Use an HTTPS base URL or a loopback server, without credentials, query or fragment.',
  credentials: 'Check the API key and its permissions, then retry.',
  unavailable: 'Check the server address and connection. For a local model, start the server and refresh.',
  timeout: 'The check timed out. Check the server and retry.',
  missing: 'Model not listed. Choose another model or install it locally and refresh.',
  unsupported: 'Tool support could not be verified. Choose a model with tool support.',
  catalog: 'Could not read the model list. Check the base URL and model API support.',
  limited: 'The provider is rate limiting requests. Wait a moment and retry.',
  cancelled: 'Check cancelled.',
  oauth: 'Check your ChatGPT sign-in and retry.',
};

export type SetupCheckResult = 'ok' | keyof typeof setupErrors;
