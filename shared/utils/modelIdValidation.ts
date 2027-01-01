import { isRetiredModel, RETIRED_MODEL_MESSAGE } from '../retiredModels';
import {
  INTERPRETER_MODEL_ID_SET,
  OPENROUTER_MODEL_ID_SET,
} from '../generated/modelCatalog';

export function isValidHostedModelId(modelId: string): boolean {
  return INTERPRETER_MODEL_ID_SET.has(modelId) || OPENROUTER_MODEL_ID_SET.has(modelId);
}

export function validateProfileModelId(
  provider: string | undefined,
  modelId: string | undefined,
): string | null {
  if (isRetiredModel({ provider, modelId: modelId?.trim() })) return RETIRED_MODEL_MESSAGE;
  return null;
}
