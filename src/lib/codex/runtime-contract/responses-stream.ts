// Responses-wire SSE bodies for scripted stub turns. Each builder returns one
// complete model response; the runtime calls the stub again after a tool call.

function event(data: Record<string, unknown>): string {
  return `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;
}

let responseCounter = 0;

function created(id: string): string {
  return event({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } });
}

function completed(id: string, totalTokens = 20): string {
  return event({
    type: "response.completed",
    response: {
      id,
      object: "response",
      status: "completed",
      usage: {
        input_tokens: totalTokens - 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 10,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: totalTokens,
      },
    },
  });
}

export type StreamPart =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; summary: string; content: string }
  | { kind: "function_call"; callId: string; name: string; namespace?: string; arguments: Record<string, unknown> }
  | { kind: "custom_tool_call"; callId: string; name: string; input: string };

/** One model response made of the given output items, in order. */
export function responseStream(parts: StreamPart[], options: { totalTokens?: number } = {}): string {
  const id = `resp_contract_${++responseCounter}`;
  let out = created(id);
  parts.forEach((part, outputIndex) => {
    const itemId = `${id}_item_${outputIndex}`;
    switch (part.kind) {
      case "text": {
        const item = { id: itemId, type: "message", role: "assistant", content: [] as unknown[] };
        out += event({ type: "response.output_item.added", output_index: outputIndex, item });
        out += event({ type: "response.content_part.added", item_id: itemId, output_index: outputIndex, content_index: 0, part: { type: "output_text", text: "" } });
        for (const delta of part.text.match(/.{1,8}/gs) ?? [part.text]) {
          out += event({ type: "response.output_text.delta", item_id: itemId, output_index: outputIndex, content_index: 0, delta });
        }
        out += event({
          type: "response.output_item.done",
          output_index: outputIndex,
          item: { ...item, content: [{ type: "output_text", text: part.text }] },
        });
        break;
      }
      case "reasoning": {
        const item = { id: itemId, type: "reasoning", summary: [] as unknown[] };
        out += event({ type: "response.output_item.added", output_index: outputIndex, item });
        out += event({ type: "response.reasoning_summary_part.added", item_id: itemId, output_index: outputIndex, summary_index: 0, part: { type: "summary_text", text: "" } });
        out += event({ type: "response.reasoning_summary_text.delta", item_id: itemId, output_index: outputIndex, summary_index: 0, delta: part.summary });
        out += event({ type: "response.reasoning_text.delta", item_id: itemId, output_index: outputIndex, content_index: 0, delta: part.content });
        out += event({
          type: "response.output_item.done",
          output_index: outputIndex,
          item: {
            id: itemId,
            type: "reasoning",
            summary: [{ type: "summary_text", text: part.summary }],
            content: [{ type: "reasoning_text", text: part.content }],
          },
        });
        break;
      }
      case "function_call": {
        out += event({
          type: "response.output_item.done",
          output_index: outputIndex,
          item: {
            id: itemId,
            type: "function_call",
            call_id: part.callId,
            name: part.name,
            ...(part.namespace ? { namespace: part.namespace } : {}),
            arguments: JSON.stringify(part.arguments),
          },
        });
        break;
      }
      case "custom_tool_call": {
        out += event({
          type: "response.output_item.done",
          output_index: outputIndex,
          item: { id: itemId, type: "custom_tool_call", call_id: part.callId, name: part.name, input: part.input },
        });
        break;
      }
    }
  });
  return out + completed(id, options.totalTokens);
}

export function textResponse(text: string): string {
  return responseStream([{ kind: "text", text }]);
}

/** Reads the request body the runtime sent to `/responses`. */
export type ResponsesRequestBody = {
  model?: string;
  input?: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
};

/** The last user text in a Responses request, used as the script key. */
export function lastUserText(body: unknown): string {
  const input = (body as ResponsesRequestBody | undefined)?.input ?? [];
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index]!;
    if (item.type === "message" && item.role === "user") {
      const content = item.content as Array<{ text?: string }> | string | undefined;
      if (typeof content === "string") return content;
      return (content ?? []).map((part) => part.text ?? "").join("\n");
    }
  }
  return "";
}

/** Call ids whose outputs the runtime already sent back in this request. */
export function answeredCallIds(body: unknown): Set<string> {
  const input = (body as ResponsesRequestBody | undefined)?.input ?? [];
  const ids = new Set<string>();
  for (const item of input) {
    if (
      (item.type === "function_call_output" || item.type === "custom_tool_call_output")
      && typeof item.call_id === "string"
    ) {
      ids.add(item.call_id);
    }
  }
  return ids;
}

export function toolNames(body: unknown): string[] {
  const tools = (body as ResponsesRequestBody | undefined)?.tools ?? [];
  return tools.map((tool) => String(tool.name ?? tool.type ?? ""));
}
