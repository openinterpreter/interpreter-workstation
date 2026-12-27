type UnknownRecord = Record<string, unknown>;

export interface MediaRunResult {
  endpoint_id: string;
  request_id: string | null;
  output: UnknownRecord;
  output_urls: string[];
  billable_units: number | null;
  cost_usd: number | null;
  cost_unit: string | null;
  billing?: {
    updated_monthly_tokens: number;
    updated_purchased_tokens: number;
    tokens_not_deducted: number;
    estimated_interpreter_tokens?: number;
    estimated_interpreter_charge_usd?: number;
    charged_interpreter_tokens?: number;
    charged_interpreter_usd?: number;
    interpreter_token_price_usd?: number;
    interpreter_profit_margin_percent?: number;
  };
}

export async function fetchMediaAiJson<T>(
  _pathSuffix: string,
  _init: RequestInit = {},
): Promise<T> {
  throw new Error("Interpreter hosted media is unavailable.");
}

export async function uploadLocalFileToHostedMedia(
  _localPath: string,
  _signal?: AbortSignal,
): Promise<string> {
  throw new Error("Interpreter hosted media is unavailable.");
}

export async function runMediaAiProxyStream(
  _args: {
    endpointId: string;
    input: UnknownRecord;
    timeoutSeconds: number;
    signal?: AbortSignal;
  },
  _onProgress?: (fields: Record<string, unknown>) => Promise<void> | void,
): Promise<MediaRunResult> {
  throw new Error("Interpreter hosted media is unavailable.");
}
