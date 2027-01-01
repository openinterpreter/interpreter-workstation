const EXPENSIVE_MODEL_IDS = new Set([
  'anthropic/claude-opus-4.6',
  'anthropic/claude-opus-4.7',
  'claude-opus-4.6',
  'claude-opus-4.7',
  'openai/gpt-5.4',
  'gpt-5.4',
  'google/gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview',
]);

export function normalizeModelId(modelId?: string | null): string {
  return modelId?.trim().toLowerCase() ?? '';
}

export function isExpensiveModelId(modelId?: string | null): boolean {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return false;
  return EXPENSIVE_MODEL_IDS.has(normalized);
}
