import { describe, expect, test } from "bun:test";
import { detectSingleWindowForBounds, extractStickyChatMessages } from "./sticky-chat";

describe("extractStickyChatMessages", () => {
  test("extracts user prompt inside <user_request> and strips overlay tags", () => {
    const messages = extractStickyChatMessages([
      {
        id: "turn-1",
        status: "completed",
        items: [
          {
            type: "userMessage",
            id: "u-1",
            content: [
              {
                type: "text",
                text: "<overlay_context>Target app: Chrome</overlay_context>\n\n<user_request>\n@[Target region](</tmp/screen.png>)\nFill out this form\n</user_request>",
              },
            ],
          },
          {
            type: "agentMessage",
            id: "a-1",
            text: "Filled and submitted the form for Maya Lin.",
          },
        ],
      },
    ]);

    expect(messages).toEqual([
      { id: "u-1", role: "user", text: "Fill out this form" },
      { id: "a-1", role: "assistant", text: "Filled and submitted the form for Maya Lin.", streaming: false },
    ]);
  });

  test("strips nested overlay_whole_computer_state and overlay_available_tools and omits continuation reminders", () => {
    const messages = extractStickyChatMessages([
      {
        id: "turn-1",
        status: "completed",
        items: [
          {
            type: "userMessage",
            id: "u-1",
            content: [
              {
                type: "text",
                text: "<user_request>\n@[Target region](</tmp/r.png>)\n\n<overlay_whole_computer_state>\n<overlay_context_packet>ctx</overlay_context_packet>\n<browser_tabs>tabs</browser_tabs>\n</overlay_whole_computer_state>\n\n<overlay_working_preferences source=\"saved\">\nConcise\n</overlay_working_preferences>\n\n<overlay_available_tools>\n<tool name=\"click\" />\n</overlay_available_tools>\n\nFill out the form.\n</user_request>",
              },
            ],
          },
          {
            type: "agentMessage",
            id: "a-1",
            text: "Filled the fields.",
          },
        ],
      },
      {
        id: "turn-2",
        status: "completed",
        items: [
          {
            type: "userMessage",
            id: "u-2",
            content: [
              {
                type: "text",
                text: "The live Interpreter Overlay session is still attached. Do not finish this turn while the live overlay session remains attached.",
              },
            ],
          },
          {
            type: "agentMessage",
            id: "a-2",
            text: "Expense submitted successfully.",
          },
        ],
      },
    ]);

    expect(messages).toEqual([
      { id: "u-1", role: "user", text: "Fill out the form." },
      { id: "a-1", role: "assistant", text: "Filled the fields.", streaming: false },
      { id: "a-2", role: "assistant", text: "Expense submitted successfully.", streaming: false },
    ]);
  });
});

describe("detectSingleWindowForBounds", () => {
  test("pins when all sample points land on the same window", async () => {
    const win = { pid: 100, cgWindowId: 42, ownerName: "Google Chrome", title: "Form", bounds: { x: 0, y: 0, width: 1000, height: 800 } };
    const result = await detectSingleWindowForBounds({ x: 100, y: 100, width: 400, height: 300 }, async () => win);
    expect(result.pinnedToWindow).toBe(true);
    expect(result.target?.cgWindowId).toBe(42);
  });

  test("stays screen-pinned when selection spans multiple windows", async () => {
    let calls = 0;
    const result = await detectSingleWindowForBounds({ x: 100, y: 100, width: 800, height: 500 }, async () => {
      calls += 1;
      return {
        pid: calls === 1 ? 100 : 200,
        cgWindowId: calls === 1 ? 42 : 99,
        ownerName: calls === 1 ? "Chrome" : "Notepad",
        title: "Window",
        bounds: { x: 0, y: 0, width: 1000, height: 800 },
      };
    });
    expect(result.pinnedToWindow).toBe(false);
    expect(result.target).toBeNull();
  });
});
