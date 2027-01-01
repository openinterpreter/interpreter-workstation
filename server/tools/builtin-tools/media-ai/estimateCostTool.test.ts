import { describe, expect, spyOn, test } from 'bun:test';
import { estimateMediaCostTool } from './estimateCostTool';
import * as proxy from './proxy';

const endpointId = 'fal-ai/nano-banana-pro/edit';

describe('estimateMediaCostTool', () => {
  test('requires an endpoint before requesting pricing', async () => {
    const result = await estimateMediaCostTool.handler({ endpoint_id: ' / ' });
    expect(result).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'Error: endpoint_id is required.' }],
    });
  });

  for (const [label, metadata] of [
    ['standard pricing', {}],
    ['pricing with obsolete account fields', {
      interpreter_pricing: { token_price_usd: 0.000003, profit_margin_percent: 8 },
    }],
  ] as const) {
    test(`returns only raw provider cost for ${label}`, async () => {
      // Exercise price arithmetic with supplied data only. The real hosted proxy is retired.
      const pricing = spyOn(proxy, 'fetchMediaAiJson').mockResolvedValue({
        prices: [{ endpoint_id: endpointId, unit_price: 0.15, unit: 'image', currency: 'USD' }],
        ...metadata,
      });
      try {
        const result = await estimateMediaCostTool.handler({
          endpoint_id: endpointId,
          num_outputs: 2,
        });
        expect(pricing).toHaveBeenCalledWith('/pricing?endpoint_id=fal-ai%2Fnano-banana-pro%2Fedit');
        expect(result.isError).toBe(false);
        const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
        expect(JSON.parse(String(text))).toEqual({
          endpoint_id: endpointId,
          pricing: {
            raw_fal_per_unit_usd: 0.15,
            unit: 'image',
            currency: 'USD',
            num_outputs: 2,
            raw_fal_total_usd: 0.3,
          },
        });
      } finally {
        pricing.mockRestore();
      }
    });
  }

  test('retired pricing stays offline for legacy, external and local callers', async () => {
    const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    try {
      for (const provider of [undefined, 'hosted', 'openai-oauth', 'local'] as const) {
        const result = await estimateMediaCostTool.handler(
          { endpoint_id: endpointId, num_outputs: 2 },
          provider && { modelConfig: { provider, modelId: 'synthetic-model' } },
        );
        expect(result).toEqual({
          isError: true,
          content: [{
            type: 'text',
            text: 'Failed to estimate media cost: Interpreter hosted media is unavailable.',
          }],
        });
      }
      expect(network).not.toHaveBeenCalled();
      expect(estimateMediaCostTool.description).toBe('Hosted media pricing is unavailable.');
    } finally {
      network.mockRestore();
    }
  });
});
