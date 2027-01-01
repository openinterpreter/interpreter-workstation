import { describe, expect, test } from 'vitest';
import { buildToolCallInfoFromItem } from '../../../src/lib/codex/tool-call-info';
import { parseBuiltinToolCallCommand } from '../../../src/lib/codex/tool-call-format';
import type { ToolCallInfo } from '../../../src/hooks/use-chat';
import {
  buildCuaArtifactsForToolCalls,
  extractCuaStep,
  isCuaToolCall,
} from './cuaArtifact';

function makeCommandToolCall(
  id: string,
  command: string,
  output?: string,
  state: ToolCallInfo['state'] = 'complete',
): ToolCallInfo {
  return {
    id,
    type: 'commandExecution',
    label: 'Command',
    state,
    output,
    item: {
      id,
      type: 'commandExecution',
      pluginId: null,
      scriptPath: null,
      command,
      cwd: '/tmp',
      processId: null,
      source: 'agent',
      status: state === 'loading' ? 'inProgress' : state === 'error' ? 'failed' : 'completed',
      commandActions: [],
      aggregatedOutput: output ?? null,
      exitCode: state === 'error' ? 1 : 0,
      durationMs: 120,
    },
  };
}

describe('cuaArtifact', () => {
  test('detects and parses CLI commandExecution CUA calls including macOS and Windows wrappers', () => {
    const macOutput = JSON.stringify({
      content: [
        {
          type: 'text',
          text: [
            'Computer Use state (CUA App Version: Interpreter)',
            '<app_state>',
            'App=com.apple.calculator (pid 1234)',
            'Window: "Calculator", App: Calculator.',
            '</app_state>',
          ].join('\n'),
        },
        {
          type: 'text',
          text: 'Image content is available at: /tmp/sandbox/calc-1.jpg',
        },
      ],
      imagePaths: ['/tmp/sandbox/calc-1.jpg'],
    });

    const macCall = makeCommandToolCall(
      'cua-mac-1',
      `/bin/zsh -lc 'interpreter-app tools builtin-cua-driver get_app_state --json '"'"'{"app":"Calculator"}'"'"''`,
      macOutput,
    );

    expect(isCuaToolCall(macCall)).toBe(true);
    const macStep = extractCuaStep(macCall);
    expect(macStep).toMatchObject({
      toolCallId: 'cua-mac-1',
      toolName: 'get_app_state',
      appName: 'Calculator',
      windowTitle: 'Calculator',
      actionLabel: 'Inspected Calculator',
      status: 'complete',
      screenshotPath: '/tmp/sandbox/calc-1.jpg',
    });

    const winCall = makeCommandToolCall(
      'cua-win-1',
      'cmd.exe /c "%INTERPRETER_CLI_PATH%" tools builtin-cua-driver click --json "{\\"app\\":\\"Notepad\\",\\"x\\":140,\\"y\\":220}"',
      'Image content is available at: C:\\temp\\notepad.png',
    );
    expect(isCuaToolCall(winCall)).toBe(true);
    expect(extractCuaStep(winCall)).toMatchObject({
      toolName: 'click',
      appName: 'Notepad',
      actionLabel: 'Clicked (140, 220)',
      screenshotPath: 'C:\\temp\\notepad.png',
    });
  });

  test('recognizes the Windows literal stdin example without evaluating shell expressions', () => {
    const target = '& $env:INTERPRETER_CLI_PATH tools builtin-cua-driver get_app_state --stdin-json';
    const command = String.raw`'{"app":"Example \u0027A\u0027 \"\u03a9\"","path":"C:\\Program Files\\Example"}' | ${target}`;
    const call = makeCommandToolCall('cua-stdin', command);
    expect(extractCuaStep(call)).toMatchObject({ toolName: 'get_app_state', appName: `Example 'A' "Ω"` });
    for (const invalid of [`'{bad}' | ${target}`, `$data | ${target}`, `${command} ; other`]) {
      expect(isCuaToolCall(makeCommandToolCall('other', invalid))).toBe(false);
    }
  });

  // OIX .72 joins argv with shlex. The adjacent double- and single-quoted
  // fragments after the call operator are a single PowerShell -Command word.
  const inspect = String.raw`"'{\"app\":\"Calculator\"}' | & "'$env:INTERPRETER_CLI_PATH tools builtin-cua-driver get_app_state --stdin-json'`;
  test.each([
    'powershell.exe -Command',
    String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command`,
    String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command`,
  ])('recognizes a projected inspection through %s', (shell) => {
    const call = makeCommandToolCall('projected', `${shell} ${inspect}`, undefined, 'loading');
    expect(extractCuaStep(call)).toMatchObject({ toolName: 'get_app_state', appName: 'Calculator', status: 'loading' });
  });

  test('keeps projected data out of the card and respects a declined item', () => {
    const command = String.raw`pwsh -Command "'{\"app\":\"Éditeur 東京\",\"text\":\"A \\\"quote\\\"\",\"path\":\"C:\\\\Test Folder\\\\file\"}' | & "'$env:INTERPRETER_CLI_PATH tools builtin-cua-driver type_text --stdin-json'`;
    expect(parseBuiltinToolCallCommand(command)?.args).toEqual({
      app: 'Éditeur 東京', text: 'A "quote"', path: String.raw`C:\Test Folder\file`,
    });
    const item = makeCommandToolCall('projection', command).item;
    if (item?.type !== 'commandExecution') throw new Error('Expected command fixture');
    const call = buildToolCallInfoFromItem({ ...item, status: 'declined', exitCode: null });
    const step = extractCuaStep(call);
    expect(step).toMatchObject({ appName: 'Éditeur 東京', status: 'error', actionLabel: 'Type text' });
    expect(step?.argsSummary).toBeUndefined();
    expect(JSON.stringify([step, call.label, call.details, call.target])).not.toMatch(/quote|Test Folder|INTERPRETER_CLI_PATH/);
  });

  test('rejects ambiguous, unrelated and compound projected commands', () => {
    for (const command of [
      `other.exe -Command ${inspect}`,
      `pwsh -File ${inspect}`,
      `pwsh -Command ${inspect} extra`,
      `pwsh -Command ${inspect.slice(0, -1)}`,
      `pwsh -Command ${inspect.replace('| & "', '| & " ')}`,
      `pwsh -Command ${inspect.replace('Calculator', '$variable')}`,
      `pwsh -Command ${inspect.replace('Calculator', '‘other’')}`,
      `pwsh -Command ${inspect.replace('get_app_state', 'unknown_tool')}`,
      `pwsh -Command ${inspect.replace('builtin-cua-driver', 'other')}`,
    ]) {
      expect(isCuaToolCall(makeCommandToolCall('unrelated', command))).toBe(false);
    }
  });

  test('detects and parses mcpToolCall and dynamicToolCall CUA items with inline image content', () => {
    const mcpCall: ToolCallInfo = {
      id: 'cua-mcp-1',
      type: 'mcpToolCall',
      label: 'get_app_state',
      state: 'complete',
      item: {
        id: 'cua-mcp-1',
        type: 'mcpToolCall',
        server: 'builtin-cua-driver',
        tool: 'get_app_state',
        status: 'completed',
        arguments: { app: 'Calculator' },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: true,
        result: {
          content: [
            { type: 'text', text: 'Window: "Scientific", App: Calculator.' },
            { type: 'image', image: { data: 'QUJDREVGRw==', mimeType: 'image/jpeg' } },
          ],
          structuredContent: null,
          _meta: null,
        },
        error: null,
        durationMs: 95,
      },
    };

    expect(isCuaToolCall(mcpCall)).toBe(true);
    expect(extractCuaStep(mcpCall)).toMatchObject({
      appName: 'Calculator',
      windowTitle: 'Scientific',
      actionLabel: 'Inspected Calculator',
      screenshotDataUrl: 'data:image/jpeg;base64,QUJDREVGRw==',
    });

    const dynamicCall: ToolCallInfo = {
      id: 'cua-dyn-1',
      type: 'dynamicToolCall',
      label: 'builtin-cua-driver__type_text',
      state: 'loading',
      item: {
        id: 'cua-dyn-1',
        type: 'dynamicToolCall',
        namespace: 'builtin-cua-driver',
        tool: 'type_text',
        arguments: { app: 'TextEdit', text: 'hello world' },
        status: 'inProgress',
        contentItems: [
          { type: 'inputImage', imageUrl: 'data:image/png;base64,WVlZWQ==' },
        ],
        success: null,
        durationMs: null,
      },
    };

    expect(isCuaToolCall(dynamicCall)).toBe(true);
    expect(extractCuaStep(dynamicCall)).toMatchObject({
      appName: 'TextEdit',
      actionLabel: 'Typing "hello world"',
      status: 'loading',
      screenshotDataUrl: 'data:image/png;base64,WVlZWQ==',
    });
  });

  test('groups discovery and multi-step same-app CUA calls and carries screenshots forward', () => {
    const steps: ToolCallInfo[] = [
      makeCommandToolCall(
        'step-1',
        'interpreter-app tools builtin-cua-driver launch_app --json \'{"app":"Calculator"}\'',
        'Launched Calculator.',
      ),
      makeCommandToolCall(
        'step-2',
        'interpreter-app tools builtin-cua-driver get_app_state --json \'{"app":"Calculator"}\'',
        JSON.stringify({
          content: [
            { type: 'text', text: 'Window: "Calculator", App: Calculator.' },
            { type: 'text', text: 'Image content is available at: /tmp/calc-state.jpg' },
          ],
          imagePaths: ['/tmp/calc-state.jpg'],
        }),
      ),
      makeCommandToolCall(
        'step-3',
        'interpreter-app tools builtin-cua-driver click --json \'{"app":"Calculator","x":80,"y":190}\'',
        'Clicked point.',
      ),
      makeCommandToolCall(
        'step-4',
        'interpreter-app tools builtin-cua-driver list_apps --json \'{}\'',
        'Calculator - running',
      ),
    ];

    const artifacts = buildCuaArtifactsForToolCalls(steps);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      id: 'cua-step-1',
      appName: 'Calculator',
      windowTitle: 'Calculator',
      latestScreenshotPath: '/tmp/calc-state.jpg',
      activeStepIndex: 3,
    });
    expect(artifacts[0]?.steps).toHaveLength(4);
    expect(artifacts[0]?.steps[2]?.screenshotPath).toBe('/tmp/calc-state.jpg');
    expect(artifacts[0]?.steps[2]?.actionLabel).toBe('Clicked (80, 190)');
  });

  test('ignores non-CUA commands and tool calls', () => {
    const shellCall = makeCommandToolCall('sh-1', 'ls -la /tmp', 'file.txt');
    const otherBuiltin = makeCommandToolCall(
      'bi-1',
      'interpreter-app tools builtin-interpreter interpreter_refresh_file --json \'{"path":"/tmp/a.md"}\'',
    );
    expect(isCuaToolCall(shellCall)).toBe(false);
    expect(isCuaToolCall(otherBuiltin)).toBe(false);
    expect(buildCuaArtifactsForToolCalls([shellCall, otherBuiltin])).toEqual([]);
  });

  test('detects and groups builtin-interpreter-overlay calls and merges with builtin-cua-driver on the same target', () => {
    const readContextOutput = [
      'Interpreter Overlay live context',
      'Capture bounds: x=10, y=20, width=500, height=400',
      'Element count: 4',
      'target_app_name: Google Chrome',
      'target_browser_title: Lead Form',
      '@[Screen region](</tmp/interpreter-overlay/overlay-scope-101.png>)',
      '<window name="Lead Form"><button>Submit</button></window>',
    ].join('\n');

    const readCall = makeCommandToolCall(
      'ov-1',
      'interpreter-app tools builtin-interpreter-overlay overlay_read_context --json \'{}\'',
      readContextOutput,
    );

    const batchCall: ToolCallInfo = {
      id: 'ov-2',
      type: 'mcpToolCall',
      label: 'computer_batch',
      state: 'complete',
      item: {
        id: 'ov-2',
        type: 'mcpToolCall',
        server: 'builtin-interpreter-overlay',
        tool: 'computer_batch',
        status: 'completed',
        arguments: {
          actions: [
            {
              seq: 1,
              tool: {
                name: 'type',
                params: {
                  element_id: 'element_index:3',
                  element_description: 'Email',
                  text: 'ada@example.com',
                },
              },
            },
            {
              seq: 2,
              tool: {
                name: 'click',
                params: {
                  element_id: 'element_index:7',
                  element_description: 'Submit',
                },
              },
            },
          ],
        },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: false,
        result: {
          content: [
            {
              type: 'text',
              text: 'computer_batch execution result\nrequested_actions: 2\n<window name="Lead Form">',
            },
          ],
          structuredContent: null,
          _meta: null,
        },
        error: null,
        durationMs: 140,
      },
    };

    const hiddenCall: ToolCallInfo = {
      id: 'ov-hidden',
      type: 'mcpToolCall',
      label: 'call_hidden_agent',
      state: 'complete',
      item: {
        id: 'ov-hidden',
        type: 'mcpToolCall',
        server: 'builtin-interpreter-overlay',
        tool: 'call_hidden_agent',
        status: 'completed',
        arguments: { task: 'fill form' },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: false,
        result: null,
        error: null,
        durationMs: 250,
      },
    };

    const cuaClick = makeCommandToolCall(
      'cua-follow',
      'interpreter-app tools builtin-cua-driver click --json \'{"app":"Google Chrome","element_index":"7"}\'',
      'Clicked element 7.',
    );

    expect(isCuaToolCall(readCall)).toBe(true);
    expect(isCuaToolCall(batchCall)).toBe(true);
    expect(isCuaToolCall(hiddenCall)).toBe(false);

    const artifacts = buildCuaArtifactsForToolCalls([readCall, batchCall, cuaClick, hiddenCall]);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      appName: 'Google Chrome',
      windowTitle: 'Lead Form',
      latestScreenshotPath: '/tmp/interpreter-overlay/overlay-scope-101.png',
      activeStepIndex: 2,
    });
    expect(artifacts[0]?.steps.map((step) => step.actionLabel)).toEqual([
      'Read selected elements',
      'Ran 2 actions (Type, Click)',
      'Clicked element #7',
    ]);
    expect(artifacts[0]?.steps[1]?.screenshotPath).toBe('/tmp/interpreter-overlay/overlay-scope-101.png');
    expect(artifacts[0]?.steps[2]?.screenshotPath).toBe('/tmp/interpreter-overlay/overlay-scope-101.png');
  });

  test('extracts screenshot paths from single-line JSON text, truncated output, and adjacent imageView items', () => {
    const truncatedJsonOutput = '{"content":[{"type":"text","text":"Window: \\"Calculator\\", App: Calculator.\\nImage content is available at: /Users/test/Application Support/interpreter/sandbox/computer-use-calculator-1.jpg"}],"imagePaths":["/Users/test/Application Support/interpreter/sandbox/computer-use-calculator-1.jpg"]';
    const truncatedCall = makeCommandToolCall(
      'cua-trunc-1',
      'interpreter-app tools builtin-cua-driver get_app_state --json \'{"app":"Calculator"}\'',
      truncatedJsonOutput,
    );
    expect(extractCuaStep(truncatedCall)?.screenshotPath).toBe(
      '/Users/test/Application Support/interpreter/sandbox/computer-use-calculator-1.jpg',
    );

    const stateCallNoOutput = makeCommandToolCall(
      'cua-no-out-1',
      'interpreter-app tools builtin-cua-driver get_app_state --json \'{"app":"Calculator"}\'',
      '<app_state>Window: "Calculator", App: Calculator.</app_state>',
    );
    const viewedImageCall: ToolCallInfo = {
      id: 'img-view-1',
      type: 'imageView',
      label: 'Viewed',
      state: 'complete',
      item: {
        type: 'imageView',
        id: 'img-view-1',
        path: '/Users/test/Application Support/interpreter/sandbox/computer-use-calculator-2.jpg',
      },
    };
    const artifacts = buildCuaArtifactsForToolCalls([stateCallNoOutput, viewedImageCall]);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      appName: 'Calculator',
      latestScreenshotPath: '/Users/test/Application Support/interpreter/sandbox/computer-use-calculator-2.jpg',
    });
    expect(artifacts[0]?.steps[0]?.screenshotPath).toBe(
      '/Users/test/Application Support/interpreter/sandbox/computer-use-calculator-2.jpg',
    );
  });
});
