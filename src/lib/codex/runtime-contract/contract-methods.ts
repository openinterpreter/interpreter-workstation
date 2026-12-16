import {
  CLIENT_METHOD,
  CLIENT_NOTIFICATION_METHOD,
  SERVER_METHOD,
  SERVER_REQUEST_METHOD,
} from "../protocol";

/**
 * Every app-server name Workstation depends on, grouped in the order the suite
 * runs them. "providers-and-models" runs first and can run alone
 * (`bun test -t providers-and-models`).
 *
 * The set must equal the names declared in protocol.ts plus the two Goal
 * notifications Workstation matches by string (server/utils/goalNotices.ts),
 * which the suite asserts, so a new name in Workstation fails the suite until
 * it is placed here.
 */
export const CONTRACT_GROUPS = {
  "providers-and-models": [
    "interpreter/provider/list",
    "interpreter/provider/set",
    "interpreter/model/list",
    "interpreter/model/set",
    "interpreter/harness/list",
    "interpreter/harness/set",
    "model/list",
    "thread/settings/update",
  ],
  "connection-and-config": [
    "initialize",
    "initialized",
    "config/read",
    "config/value/write",
    "config/batchWrite",
    "skills/list",
    "skills/config/write",
    "skills/changed",
  ],
  threads: [
    "thread/start",
    "thread/started",
    "thread/resume",
    "thread/fork",
    "thread/name/set",
    "thread/name/updated",
    "thread/archive",
    "thread/unarchive",
    "thread/list",
    "thread/read",
    "thread/turns/list",
    "thread/loaded/list",
    "thread/queue/list",
  ],
  "goals-and-caller-policy": [
    "thread/goal/set",
    "thread/goal/get",
    "thread/goal/clear",
    "thread/goal/document/get",
    "thread/goal/document/set",
    "thread/goal/document/create",
    "thread/goal/updated",
    "thread/goal/cleared",
    "agent/callerPolicy/read",
    "agent/callerPolicy/repair",
  ],
  "turns-and-streaming": [
    "turn/start",
    "turn/started",
    "item/started",
    "item/completed",
    "item/agentMessage/delta",
    "turn/completed",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/textDelta",
    "turn/steer",
    "turn/interrupt",
    "error",
    "thread/compacted",
    "turn/plan/updated",
    "item/plan/delta",
    "rawResponseItem/completed",
  ],
  "background-terminals": [
    "item/commandExecution/outputDelta",
    "item/commandExecution/terminalInteraction",
    "thread/backgroundTerminals/list",
    "thread/backgroundTerminals/status",
    "thread/backgroundTerminals/clean",
  ],
  "server-requests": [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/fileChange/outputDelta",
    "item/tool/requestUserInput",
    "item/tool/call",
    "applyPatchApproval",
    "execCommandApproval",
  ],
  mcp: [
    "config/mcpServer/reload",
    "mcpServer/startupStatus/updated",
    "mcpServerStatus/list",
    "mcpServer/tool/call",
    "mcpServer/resource/read",
    "mcpServer/elicitation/request",
    "item/mcpToolCall/progress",
    "mcpServer/oauth/login",
    "mcpServer/oauthLogin/completed",
  ],
  account: [
    "account/rateLimits/read",
    "account/login/start",
    "account/login/cancel",
    "account/login/completed",
    "account/updated",
    "account/read",
    "account/logout",
  ],
  platform: ["windowsSandbox/setupStart", "windowsSandbox/setupCompleted"],
} as const;

export type ContractGroup = keyof typeof CONTRACT_GROUPS;
export type ContractMethod = (typeof CONTRACT_GROUPS)[ContractGroup][number];

export const CONTRACT_METHODS: ReadonlyArray<{ method: ContractMethod; group: ContractGroup }> =
  (Object.entries(CONTRACT_GROUPS) as Array<[ContractGroup, readonly ContractMethod[]]>).flatMap(
    ([group, methods]) => methods.map((method) => ({ method, group })),
  );

/** The names Workstation declares, independent of this suite's grouping. */
export function workstationDeclaredMethods(): string[] {
  return [
    ...Object.values(CLIENT_METHOD),
    ...Object.values(CLIENT_NOTIFICATION_METHOD),
    ...Object.values(SERVER_METHOD),
    ...Object.values(SERVER_REQUEST_METHOD),
    // Matched by string in server/utils/goalNotices.ts:143,153.
    "thread/goal/updated",
    "thread/goal/cleared",
  ];
}
