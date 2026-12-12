/**
 * Interpreter Server
 *
 * Provides tools for querying and controlling the Interpreter UI.
 * Tools use the workstationService for direct access to the Electron main process.
 */

import type { BuiltinServerDefinition } from '../../builtinTools';
import { getContextTool } from './getContextTool';
import { getLayoutTool } from './getLayoutTool';
import { setLayoutTool } from './setLayoutTool';
import { getSelectionTool } from './getSelectionTool';
import { closeTabTool } from './closeTabTool';
import { refreshFileTool } from './refreshFileTool';
import { wakeScheduleTool } from './wakeScheduleTool';
import { goalResumeTool, goalRevisionTool } from './goalRevisionTool';
import { callerPolicyReadTool } from './callerPolicyTool';
import { goalDocumentCreateTool, goalDocumentReadTool, goalDocumentUpdateTool } from './goalDocumentTool';
import { nativeTerminalListTool, nativeTerminalStatusTool } from './nativeTerminalStatusTool';
import { currentTaskTool } from './currentTaskTool';
import { threadInventoryTool } from './threadInventoryTool';
import { threadArtifactCreateTool, threadArtifactReadTool } from './threadArtifactTool';
import { settingsGetTool } from './settingsGetTool';
import { settingsSetTool } from './settingsSetTool';
import { usageGetTool } from './usageGetTool';
import { showInFolderTool } from './showInFolderTool';
import {
  customInstructionsGetTool,
  customInstructionsSetTool,
} from './customInstructionsTool';
import { wholeComputerStateGetTool } from './wholeComputerStateTool';
import { browserTabActivateTool } from './browserTabActivateTool';
import { browserPageInspectTool } from './browserPageInspectTool';
import { browserPageTraceTool } from './browserPageTraceTool';
import { browserPageClickTool } from './browserPageClickTool';
import { browserPageTypeTool } from './browserPageTypeTool';
import { browserPageSelectTool } from './browserPageSelectTool';
import { browserPageScrollTool } from './browserPageScrollTool';
import { browserPageEvalTool } from './browserPageEvalTool';
import { readImageTool } from './readImageTool';
import { displayInSimpleModeTool } from './displayInSimpleModeTool';
import { createInterfaceTool, openInterfaceTool } from './interfaceTools';
import {
  deviceConnectionCreateTool,
  deviceConnectionRevokeTool,
  deviceConnectionsListTool,
} from './deviceConnectionTools';

export const interpreterServerDefinition: BuiltinServerDefinition = {
  id: 'builtin-interpreter',
  name: 'Interpreter',
  description: 'Query and control the Interpreter app UI',
  isBuiltin: true,
  tools: [
    getContextTool,
    getLayoutTool,
    setLayoutTool,
    getSelectionTool,
    closeTabTool,
    refreshFileTool,
    wakeScheduleTool,
    goalRevisionTool,
    callerPolicyReadTool,
    goalResumeTool,
    goalDocumentReadTool,
    goalDocumentCreateTool,
    goalDocumentUpdateTool,
    nativeTerminalStatusTool,
    currentTaskTool,
    threadInventoryTool,
    threadArtifactCreateTool,
    threadArtifactReadTool,
    nativeTerminalListTool,
    showInFolderTool,
    settingsGetTool,
    settingsSetTool,
    customInstructionsGetTool,
    customInstructionsSetTool,
    wholeComputerStateGetTool,
    readImageTool,
    displayInSimpleModeTool,
    createInterfaceTool,
    openInterfaceTool,
    browserTabActivateTool,
    browserPageInspectTool,
    browserPageTraceTool,
    browserPageClickTool,
    browserPageTypeTool,
    browserPageSelectTool,
    browserPageScrollTool,
    browserPageEvalTool,
    usageGetTool,
    deviceConnectionCreateTool,
    deviceConnectionsListTool,
    deviceConnectionRevokeTool,
  ],
  resources: [],
  prompts: [],
};
